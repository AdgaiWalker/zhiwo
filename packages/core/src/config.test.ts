/// <reference types="vitest" />
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureConfigOf, configPath, policyFor, readConfig, setTrustIn, updateConfig } from './config.js';
import { Vault } from './index.js';

const DEFAULT_CONFIG = readConfig('/nonexistent-vault-for-defaults');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'zhiwo-cfg-')); Vault.init(root); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('config.ts', () => {
  it('a client entry overrides the default policy field by field', () => {
    const cfg = { ...DEFAULT_CONFIG, clients: { narrow: { spaces: ['personal'] } } };
    expect(policyFor(cfg, 'narrow')).toMatchObject({ name: 'narrow', spaces: ['personal'], facets: ['*'] });
    expect(policyFor(cfg, 'someone-else').spaces).toEqual(['*']);
  });

  it('built-in local tools are trusted, anything else is not, until config says otherwise', () => {
    expect(policyFor(DEFAULT_CONFIG, 'cli').can).toMatchObject({ write: true, delete: true });
    expect(policyFor(DEFAULT_CONFIG, 'chatgpt').can).toMatchObject({ read: true, propose: true, write: false, delete: false });
    const cfg = { ...DEFAULT_CONFIG, clients: { chatgpt: { trust: 'trusted' as const } } };
    expect(policyFor(cfg, 'chatgpt').can?.write).toBe(true);
  });

  it('updateConfig keeps keys it does not know and writes the file whole', () => {
    writeFileSync(configPath(root), JSON.stringify({ version: 1, clients: {}, defaultPolicy: {}, futureKey: { a: 1 } }));
    updateConfig(root, (raw) => setTrustIn(raw, 'grok', 'trusted'));
    const raw = JSON.parse(readFileSync(configPath(root), 'utf8'));
    expect(raw.futureKey).toEqual({ a: 1 });
    expect(raw.clients.grok).toEqual({ trust: 'trusted' });
    expect(readConfig(root).clients.grok).toEqual({ trust: 'trusted' });
  });

  it('fails closed when config.json is invalid JSON or not an object; missing file returns independent default copies', () => {
    // Missing config returns fresh defaults each call.
    readConfig('/nonexistent-vault-for-defaults').clients.leak = { trust: 'trusted' };
    expect(readConfig('/nonexistent-vault-for-defaults')).toEqual(DEFAULT_CONFIG);

    writeFileSync(configPath(root), '{ not json');
    expect(() => readConfig(root)).toThrow(/config\.json/);
    const vault = Vault.open(root);
    try {
      expect(() => vault.policy('chatgpt')).toThrow(/config\.json/);
      expect(() => vault.setTrust('chatgpt', 'trusted')).toThrow(/config\.json/);
    } finally { vault.close(); }

    writeFileSync(configPath(root), '[]');
    expect(() => readConfig(root)).toThrow(/expected a JSON object/);
  });

  it('a valid config without `clients` does not hand out the shared default either', () => {
    writeFileSync(configPath(root), JSON.stringify({ version: 1 }));
    readConfig(root).clients.leak = { trust: 'trusted' };
    captureConfigOf(readConfig(root)).excludeProjects.push('leak');
    readConfig(root).defaultPolicy.spaces!.push('leak');
    expect(readConfig(root).defaultPolicy.spaces).toEqual(['*']);
    expect(readConfig(root).clients).toEqual({});
    expect(captureConfigOf(readConfig(root)).excludeProjects).toEqual([]);
  });

  it('the vault adds the lock and the activity log on top', () => {
    const vault = Vault.open(root);
    try {
      vault.setTrust('grok', 'trusted');
      expect(vault.policy('grok').trust).toBe('trusted');
      expect(vault.setCapture(false, 'acme-api')).toEqual({ enabled: true, excludeProjects: ['acme-api'], excludeClients: [] });
      expect(vault.readActivity({}).map((a) => a.action)).toEqual(expect.arrayContaining(['trust', 'capture-config']));
    } finally { vault.close(); }
  });
});
