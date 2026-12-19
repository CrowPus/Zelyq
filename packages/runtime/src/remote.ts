import type { FileContent, FileEntry, Preview, Snapshot } from "@zelyq/core";
import { ZelyqError } from "@zelyq/core";
import { MANAGED_CAPABILITY, readRuntimeManifest, requiredCapabilities } from "./managed.js";
import { previewUrl } from "./ports.js";
import { boundedTimeout, MAX_TIMEOUT_MS } from "./timeout.js";
import type {
  ExecOptions,
  ExecResult,
  ListOptions,
  PreviewOptions,
  ProjectRuntime,
  RuntimeConfig,
  RuntimeDriver,
  RuntimeHealth,
  ScaffoldFile,
} from "./types.js";

/**
 * Talks to a runtime host over HTTP. The host does exactly what
 * `LocalRuntimeDriver` does, but inside an isolated container it controls —
 * which is what makes shared and multi-tenant deployments safe.
 *
 * The contract is small on purpose (see docs/runtime-protocol.md). Anything
 * that can serve these routes is a valid Zelyq runtime: a container per
 * project, a Firecracker VM, a Kubernetes pod, someone's home server.
 */
export class RemoteRuntimeDriver implements RuntimeDriver {
  readonly kind = "remote" as const;

  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly execTimeoutMs: number;
  /** See `RuntimeConfig.previewUrlTemplate`, and `applyPreviewUrl` below. */
  private readonly previewUrlTemplate: string | undefined;

  constructor(config: RuntimeConfig) {
    if (!config.url) {
      throw new Error("ZELYQ_RUNTIME=remote requires ZELYQ_RUNTIME_URL");
    }
    this.baseUrl = config.url.replace(/\/+$/, "");
    this.token = config.token;
    this.execTimeoutMs = config.execTimeoutMs;
    this.previewUrlTemplate = config.previewUrlTemplate || undefined;
  }

  /**
   * A host answers with the address *it* can see — `http://<its bind
   * address>:<port>`, which is usually a loopback or `0.0.0.0` inside its own
   * container and means nothing to a browser. `ZELYQ_PREVIEW_URL_TEMPLATE` is
   * how a deployment says "previews are reachable here instead", and the
   * local and container drivers have always honoured it. Without this, the
   * one runtime that *needs* a reverse proxy — the remote one — was the one
   * that ignored the setting, and the UI was left rewriting an unusable
   * address into a different unusable address.
   *
   * Applied here rather than in the host so the template stays one setting on
   * the side that serves the browser, instead of a second copy every host
   * operator has to keep in step.
   */
  private applyPreviewUrl(preview: Preview): Preview {
    if (!this.previewUrlTemplate || preview.port === null || preview.url === null) return preview;
    return { ...preview, url: previewUrl(this.previewUrlTemplate, "", preview.port) };
  }

  async health(): Promise<RuntimeHealth> {
    try {
      const body = await this.request<{
        version?: string;
        capabilities?: string[];
        provisioning?: boolean;
      }>("GET", "/v1/health");
      return {
        kind: this.kind,
        ok: true,
        detail: body.provisioning
          ? `${this.baseUrl} (setting up its Python toolchain)`
          : this.baseUrl,
        version: body.version,
        capabilities: body.capabilities,
        ...(body.provisioning ? { provisioning: true } : {}),
      };
    } catch (error) {
      return { kind: this.kind, ok: false, detail: (error as Error).message };
    }
  }

  async ensureProject(projectId: string): Promise<ProjectRuntime> {
    return await this.request<ProjectRuntime>("POST", `/v1/projects/${projectId}`);
  }

  async removeProject(projectId: string): Promise<void> {
    await this.request("DELETE", `/v1/projects/${projectId}`);
  }

  async scaffold(projectId: string, files: ScaffoldFile[]): Promise<void> {
    await this.request("POST", `/v1/projects/${projectId}/scaffold`, { files });
  }

  async exec(projectId: string, options: ExecOptions): Promise<ExecResult> {
    const { signal, ...body } = options;
    const startedAt = Date.now();
    try {
      return await this.request<ExecResult>(
        "POST",
        `/v1/projects/${projectId}/exec`,
        { ...body, timeoutMs: body.timeoutMs ?? this.execTimeoutMs },
        // Give the host a little longer than the command itself, so a host-side
        // timeout produces a structured result instead of a socket error.
        (body.timeoutMs ?? this.execTimeoutMs) + 15_000,
        // Closing the request is the stop: the host kills the command when
        // the connection goes.
        signal,
      );
    } catch (error) {
      if (!signal?.aborted) throw error;
      return {
        exitCode: 130,
        stdout: "",
        stderr: "[stopped]",
        durationMs: Date.now() - startedAt,
        timedOut: false,
        truncated: false,
        stopped: true,
      };
    }
  }

  async listFiles(projectId: string, options: ListOptions = {}): Promise<FileEntry[]> {
    const query = new URLSearchParams();
    if (options.path) query.set("path", options.path);
    if (options.depth) query.set("depth", String(options.depth));
    if (options.includeIgnored) query.set("includeIgnored", "1");
    const suffix = query.size > 0 ? `?${query}` : "";
    const body = await this.request<{ entries: FileEntry[] }>(
      "GET",
      `/v1/projects/${projectId}/files${suffix}`,
    );
    return body.entries;
  }

  async readFile(projectId: string, path: string): Promise<FileContent> {
    return await this.request<FileContent>(
      "GET",
      `/v1/projects/${projectId}/files/${encodeURI(path)}`,
    );
  }

  async writeFile(
    projectId: string,
    path: string,
    content: string,
    encoding: "utf8" | "base64" = "utf8",
  ): Promise<void> {
    await this.request("PUT", `/v1/projects/${projectId}/files/${encodeURI(path)}`, {
      content,
      encoding,
    });
  }

  async deleteFile(projectId: string, path: string): Promise<void> {
    await this.request("DELETE", `/v1/projects/${projectId}/files/${encodeURI(path)}`);
  }

  async startPreview(projectId: string, options: PreviewOptions = {}): Promise<Preview> {
    // Only a managed project is given backend settings, so only then is there
    // a manifest to read. A host older than the stack it is handed fails to
    // parse the manifest; asking first says what to do about it instead.
    if (options.backendEnv || options.configurationRevision) {
      const manifest = await readRuntimeManifest(this, projectId);
      const required = manifest ? requiredCapabilities(manifest) : [MANAGED_CAPABILITY];
      const health = await this.health();
      const missing = required.filter((capability) => !health.capabilities?.includes(capability));
      if (missing.length > 0)
        throw ZelyqError.badRequest(
          missing.includes(MANAGED_CAPABILITY) || !manifest
            ? "Upgrade the remote runtime host to support Python backends."
            : `Upgrade the remote runtime host to run ${manifest.stack} projects.`,
        );
    }
    return this.applyPreviewUrl(
      await this.request<Preview>(
        "POST",
        `/v1/projects/${projectId}/preview/start`,
        options,
        660_000,
      ),
    );
  }

  async stopPreview(projectId: string): Promise<Preview> {
    return this.applyPreviewUrl(
      await this.request<Preview>("POST", `/v1/projects/${projectId}/preview/stop`),
    );
  }

  async previewStatus(projectId: string): Promise<Preview> {
    return this.applyPreviewUrl(
      await this.request<Preview>("GET", `/v1/projects/${projectId}/preview`),
    );
  }

  async previewLogs(projectId: string, lines = 200): Promise<string> {
    const body = await this.request<{ logs: string }>(
      "GET",
      `/v1/projects/${projectId}/preview/logs?lines=${lines}`,
    );
    return body.logs;
  }

  async archive(_projectId: string): Promise<Buffer> {
    throw ZelyqError.badRequest(
      "Pipelines cannot send an app's files from a remote runtime yet. Use a git repository as the pipeline's source.",
    );
  }

  async createSnapshot(projectId: string, label: string): Promise<Snapshot> {
    return await this.request<Snapshot>("POST", `/v1/projects/${projectId}/snapshots`, { label });
  }

  async deleteSnapshot(projectId: string, snapshotId: string): Promise<void> {
    await this.request("DELETE", `/v1/projects/${projectId}/snapshots/${snapshotId}`);
  }

  async restoreSnapshot(projectId: string, snapshotId: string): Promise<void> {
    await this.request("POST", `/v1/projects/${projectId}/snapshots/${snapshotId}/restore`);
  }

  async readSnapshotFile(
    projectId: string,
    snapshotId: string,
    filePath: string,
  ): Promise<FileContent> {
    return await this.request<FileContent>(
      "GET",
      `/v1/projects/${projectId}/snapshots/${snapshotId}/files/${encodeURI(filePath)}`,
    );
  }

  async restoreSnapshotFile(
    projectId: string,
    snapshotId: string,
    filePath: string,
  ): Promise<void> {
    await this.request("POST", `/v1/projects/${projectId}/snapshots/${snapshotId}/restore-file`, {
      path: filePath,
    });
  }

  async dispose(): Promise<void> {
    // Nothing is held open locally; the host owns every resource.
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    // The bound is checked here, at the timer, as well as in boundedTimeout.
    const waitMs = boundedTimeout(timeoutMs);
    const timer = setTimeout(
      () => controller.abort(),
      waitMs <= MAX_TIMEOUT_MS ? waitMs : MAX_TIMEOUT_MS,
    );
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          // Only when there is something to describe. Sending a JSON
          // content-type with no body is not valid, and a strict host rejects
          // it — which is how every bodyless route in this protocol failed
          // against the first host anybody built.
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        if (response.status === 404) throw ZelyqError.notFound("Runtime resource", path);
        throw new ZelyqError(
          "runtime_unavailable",
          `Runtime host returned ${response.status} for ${method} ${path}`,
          { body: text.slice(0, 1000) },
        );
      }

      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof ZelyqError) throw error;
      if ((error as Error).name === "AbortError") {
        throw new ZelyqError("runtime_unavailable", `Runtime host timed out on ${method} ${path}`);
      }
      throw new ZelyqError(
        "runtime_unavailable",
        `Cannot reach runtime host: ${(error as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
