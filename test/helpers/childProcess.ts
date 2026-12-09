import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';

/** Outcome of {@link runChild}. */
export interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a child process to completion, capturing stdout/stderr (never throws on non-zero exit). */
export function runChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** True when `command --version` (or the given probe args) runs and exits 0. */
export async function commandWorks(command: string, args: string[]): Promise<boolean> {
  try {
    const { code } = await runChild(command, args, {});
    return code === 0;
  } catch {
    return false;
  }
}

/** Free TCP port (probe → close → reuse). */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
