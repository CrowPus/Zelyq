import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { runnerSetupScript } from "@zelyq/core";
import { DEBIAN_IMAGE } from "./debian-ssh.js";

/**
 * A Debian machine with OpenSSH *and Docker*, like a VM apps are deployed to:
 * it shares this host's network and Docker, so a container it starts answers
 * on 127.0.0.1 here too. Set up with Zelyq's own setup command for `zelyq`.
 */

export interface DockerSsh {
  host: string;
  port: number;
  username: string;
  container: string;
  stop(): void;
}

export function dockerHostAvailable(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", DEBIAN_IMAGE], { stdio: "ignore" });
    return fs.existsSync("/var/run/docker.sock") && fs.existsSync("/usr/bin/docker");
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(),
      );
    });
  });
}

/** Whether an SSH server says hello on this port. */
function sshAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    const done = (answer: boolean) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(5000, () => done(false));
    socket.once("data", (chunk) => done(chunk.toString().startsWith("SSH-")));
    socket.once("error", () => done(false));
    socket.once("close", () => done(false));
  });
}

function running(container: string): boolean {
  try {
    execFileSync("docker", ["inspect", container], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Its SSH server takes a port of this host, which another test may have taken
 * while the machine was being set up: then it stops, and is started again on
 * another port.
 */
export async function startDockerSsh(publicKey: string): Promise<DockerSsh | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const machine = await startOnce(publicKey);
    if (machine) return machine;
  }
  return null;
}

/** Null when it could not be set up (no network), or its SSH server never answered. */
async function startOnce(publicKey: string): Promise<DockerSsh | null> {
  const port = await freePort();
  const socketGroup = fs.statSync("/var/run/docker.sock").gid;
  const mounts = [
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "-v",
    "/usr/bin/docker:/usr/bin/docker:ro",
  ];
  if (fs.existsSync("/usr/libexec/docker/cli-plugins")) {
    mounts.push("-v", "/usr/libexec/docker/cli-plugins:/usr/libexec/docker/cli-plugins:ro");
  }
  const container = execFileSync("docker", [
    "run",
    "-d",
    "--rm",
    "--network",
    "host",
    ...mounts,
    "--entrypoint",
    "sh",
    DEBIAN_IMAGE,
    "-c",
    [
      "apt-get update -qq >/dev/null && apt-get install -y -qq openssh-server >/dev/null",
      `groupadd -g ${socketGroup} docker 2>/dev/null || groupmod -g ${socketGroup} docker`,
      "mkdir -p /run/sshd && touch /ready",
      `exec /usr/sbin/sshd -D -e -p ${port} -o ListenAddress=127.0.0.1`,
    ].join(" && "),
  ])
    .toString()
    .trim();
  const machine: DockerSsh = {
    host: "127.0.0.1",
    port,
    username: "zelyq",
    container,
    stop: () => {
      try {
        execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
      } catch {
        // already gone
      }
    },
  };
  let deadline = Date.now() + 240_000;
  for (;;) {
    try {
      execFileSync("docker", ["exec", container, "test", "-e", "/ready"], { stdio: "ignore" });
      break;
    } catch {
      if (Date.now() > deadline || !running(container)) {
        machine.stop();
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  deadline = Date.now() + 60_000;
  while (!(await sshAnswers(port))) {
    if (Date.now() > deadline || !running(container)) {
      machine.stop();
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  // The answer may be another test's server on the same port, ours having stopped.
  if (!running(container)) return null;
  const script = runnerSetupScript({ os: "linux", user: "zelyq", publicKey, admin: false });
  execFileSync("docker", ["exec", "-i", container, "sh", "-s"], {
    input: script.split("\n").slice(1, -2).join("\n"),
  });
  return machine;
}
