import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/loadConfig.js';
import { createServer, type RunningServer } from '../../src/server.js';
import { commandWorks, getFreePort, runChild } from '../helpers/childProcess.js';

/**
 * Microsoft Graph .NET SDK compatibility (Graph user writes). Starts the emulator in-process with
 * `GRAPH_WRITES=true`, a CIAM-style issuer and a consumer-shaped directory file (tenant domain,
 * declared custom attributes, a confidential app), then runs the SDK smoke-test as a child
 * process: client-credentials token through Azure.Identity, then create / delete / deleted-items
 * batches, PATCH, revokeSignInSessions and an error, all through the real SDK. Gated on the `dotnet`
 * SDK being available; when it is absent the case skips cleanly.
 */

const TMP_DIR = fileURLToPath(new URL('../../data/.tmp/', import.meta.url));
const COMPAT_DIR = fileURLToPath(new URL('../compat/', import.meta.url));
const TENANT = '11111111-1111-1111-1111-111111111111';
const DOMAIN = 'contoso.example';
const EXTENSION_APP_ID = 'abcdef01-2345-6789-abcd-ef0123456789';
const CLIENT_ID = 'cccccccc-3333-0000-0000-000000000001';
const CLIENT_SECRET = 'sdk-smoke-secret-not-for-production';

let server: RunningServer;
let certPath: string;
const certDir = join(TMP_DIR, `e2e-graph-sdk-${randomUUID()}`);
const seedFile = join(TMP_DIR, `graph-sdk-${randomUUID()}.directory.json`);

beforeAll(async () => {
  mkdirSync(TMP_DIR, { recursive: true });
  writeFileSync(
    seedFile,
    JSON.stringify({
      version: 1,
      includeBuiltInSeed: false,
      tenant: { id: TENANT, displayName: 'Contoso Example', domain: DOMAIN },
      extensionAppId: EXTENSION_APP_ID,
      customAttributes: [
        { name: 'Login', dataType: 'string' },
        { name: 'AgeConfirmation15', dataType: 'boolean' },
        { name: 'TermsAndPrivacyConsent', dataType: 'boolean' },
      ],
      apps: [
        {
          appId: CLIENT_ID,
          displayName: 'SDK smoke client',
          isConfidential: true,
          secrets: [{ displayName: 'dev', value: CLIENT_SECRET }],
        },
      ],
    }),
  );
  const port = await getFreePort();
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    CONFIG_FILE: join(TMP_DIR, `${randomUUID()}.none.json`),
    HOST: 'localhost',
    PORT: String(port),
    PUBLIC_ORIGIN: `https://localhost:${port}`,
    TENANT_ID: TENANT,
    ISSUER: `https://${TENANT}.ciamlogin.com/${TENANT}/v2.0`,
    TLS_ENABLED: 'true',
    TLS_CERT_DIR: certDir,
    DB_PATH: join(TMP_DIR, `e2e-graph-sdk-${randomUUID()}.db`),
    SEED_FILE: seedFile,
    GRAPH_WRITES: 'true',
  });
  server = await createServer(config);
  certPath = join(certDir, 'cert.pem');
  readFileSync(certPath, 'utf8'); // sanity: the cert exists where the child reads it
}, 60_000);

afterAll(async () => {
  await server?.close();
  rmSync(certDir, { recursive: true, force: true });
  rmSync(seedFile, { force: true });
});

describe('Graph .NET SDK smoke-test', () => {
  it('batches, PATCH, revokeSignInSessions and errors through the real SDK', async () => {
    if (!(await commandWorks('dotnet', ['--version']))) {
      console.warn('[graph-sdk-compat] SKIP Graph .NET SDK: `dotnet` SDK not available on PATH');
      return;
    }
    const project = join(COMPAT_DIR, 'dotnet-graph');
    const { code, stdout, stderr } = await runChild(
      'dotnet',
      ['run', '--project', project, '-c', 'Release', '--nologo'],
      {
        EMU_ORIGIN: server.origin,
        EMU_TENANT_ID: TENANT,
        EMU_CLIENT_ID: CLIENT_ID,
        EMU_CLIENT_SECRET: CLIENT_SECRET,
        EMU_CERT_PATH: certPath,
        EMU_DOMAIN: DOMAIN,
        EMU_EXTENSION_APP_ID: EXTENSION_APP_ID,
      },
      project,
    );
    const output = `${stdout}\n${stderr}`;
    const line = output.split('\n').find((l) => l.includes('GRAPH_SDK_SMOKE:')) ?? '';
    console.info(line.trim());
    if (code !== 0 || !output.includes('GRAPH_SDK_SMOKE: PASS')) {
      throw new Error(`Graph SDK smoke failed (exit ${code}):\n${output}`);
    }
    expect(output).toContain('GRAPH_SDK_SMOKE: PASS');
  }, 600_000);
});
