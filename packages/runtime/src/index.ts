import { ContainerRuntimeDriver } from "./container.js";
import { LocalRuntimeDriver } from "./local.js";
import { RemoteRuntimeDriver } from "./remote.js";
import type { RuntimeConfig, RuntimeDriver } from "./types.js";

export {
  ContainerRuntimeDriver,
  containerCwd,
  containerName,
} from "./container.js";
export {
  defaultWorkspaceDir,
  LocalRuntimeDriver,
  listPreviewRecords,
  readPreviewRecord,
} from "./local.js";
export * from "./managed.js";
export {
  assertRealPathInside,
  DEFAULT_IGNORED,
  isIgnored,
  resolveInside,
  toPosix,
} from "./paths.js";
export { allocatePort, releasePort, waitForPort } from "./ports.js";
export * from "./preview-database.js";
export * from "./preview-failure.js";
export { RemoteRuntimeDriver } from "./remote.js";
export * from "./types.js";

/**
 * The one place that decides where code runs. Callers take a `RuntimeDriver`
 * and never learn which implementation they got.
 */
export function createRuntimeDriver(config: RuntimeConfig): RuntimeDriver {
  switch (config.kind) {
    case "local":
      return new LocalRuntimeDriver(config);
    case "remote":
      return new RemoteRuntimeDriver(config);
    case "container":
      return new ContainerRuntimeDriver(config, config.container ?? {});
    default: {
      const exhaustive: never = config.kind;
      throw new Error(`Unknown runtime kind: ${String(exhaustive)}`);
    }
  }
}
export { ARCHIVE_MAX_BYTES, tarGz } from "./archive.js";
export * from "./pipeline-machines.js";
export * from "./sandbox.js";
