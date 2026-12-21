import { StrKey } from '@stellar/stellar-sdk';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventIndexer } from './indexer';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const originalEnv = { ...process.env };

beforeEach(() => {
  process.env = {
    ...originalEnv,
    CONTRACT_ID: contractId,
    RPC_URL: 'https://soroban-testnet.stellar.org:443',
    NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  };
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

test.each([
  undefined,
  '',
  '   ',
  'not-a-contract',
  StrKey.encodeEd25519PublicKey(Buffer.alloc(32)),
  contractId.slice(0, -1) + (contractId.endsWith('A') ? 'B' : 'A'),
])('rejects invalid contract ID %s before reading storage', value => {
  if (value === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = value;
  const read = jest.spyOn(fs, 'existsSync');
  expect(() => new EventIndexer()).toThrow('CONTRACT_ID must be a valid Stellar contract address');
  expect(read).not.toHaveBeenCalledWith(path.join(__dirname, 'events.db.json'));
});

test.each(['RPC_URL', 'NETWORK_PASSPHRASE'])('requires explicit %s', name => {
  for (const value of [undefined, '', '   ']) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    expect(() => new EventIndexer()).toThrow(`${name} is required`);
  }
});

test.each([
  ['https://soroban-testnet.stellar.org:443', 'Test SDF Network ; September 2015'],
  ['https://rpc.example.org', 'Public Global Stellar Network ; September 2015'],
])('accepts explicit configuration for %s without replacing it', (url, passphrase) => {
  process.env.RPC_URL = url;
  process.env.NETWORK_PASSPHRASE = passphrase;
  jest.spyOn(fs, 'existsSync').mockReturnValue(false);
  const indexer = new EventIndexer();
  expect((indexer as any).rpcUrl).toBe(url);
  expect((indexer as any).networkPassphrase).toBe(passphrase);
  expect((indexer as any).contractId).toBe(contractId);
});

test.each([
  ['CONTRACT_ID', '', 'CONTRACT_ID must be a valid Stellar contract address'],
  ['CONTRACT_ID', 'not-a-contract', 'CONTRACT_ID must be a valid Stellar contract address'],
  ['NETWORK_PASSPHRASE', '', 'NETWORK_PASSPHRASE is required'],
])('CLI rejects invalid %s=%s before opening an API listener', (name, value, error) => {
  const result = spawnSync(process.execPath, [
    '-r', require.resolve('ts-node/register'), path.join(__dirname, 'indexer.ts'),
  ], {
    env: { ...process.env, [name]: value, PORT: '0' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(error);
  expect(result.stdout).not.toContain('API server running');
}, 30_000);
