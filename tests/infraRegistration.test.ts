import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Review finding M9: gen-registration.sh read a template that does not ship
// (serve-appservice.example.yaml), so it failed before writing anything.

describe('infra/gen-registration.sh', () => {
  it('generates a registration from the shipped template', () => {
    const dir = mkdtempSync(join(tmpdir(), 'matrix-infra-'));
    try {
      for (const file of ['gen-registration.sh', 'appservice.example.yaml']) {
        copyFileSync(join('infra', file), join(dir, file));
      }
      execFileSync('bash', [join(dir, 'gen-registration.sh')], { stdio: 'pipe' });
      const out = join(dir, 'serve-appservice.yaml');
      const yaml = readFileSync(out, 'utf8');
      expect(yaml).not.toMatch(/__(AS_TOKEN|HS_TOKEN|APP_PORT)__/);
      expect(yaml).toMatch(/^as_token: "[0-9a-f]{64}"$/m);
      expect(yaml).toMatch(/^hs_token: "[0-9a-f]{64}"$/m);
      expect(statSync(out).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
