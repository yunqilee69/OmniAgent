import { describe, expect, it } from 'vitest';
import config from '../vite.config.ts';

describe('Vite development server configuration', () => {
  it('binds the documented development URL to IPv4 loopback', async () => {
    const resolved = await config({ command: 'serve', mode: 'test' });

    expect(resolved.server).toMatchObject({ host: '127.0.0.1', port: 4318 });
  });
});
