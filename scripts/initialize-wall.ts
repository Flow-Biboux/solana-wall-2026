/**
 * Creates the on-chain Wall account by calling `initialize_wall`.
 *
 * The wall is a fresh keypair (not a PDA). It signs this one transaction,
 * the admin wallet pays rent, and the admin pubkey is stored on the account.
 * Later messages only need the wall address, which is written to
 * keys/wall-address.txt. The secret stays in keys/wall.json (gitignored).
 *
 *   npm run initialize-wall
 *   npm run initialize-wall -- --dry-run
 *   npm run initialize-wall -- --wallet ~/.config/solana/id.json --rpc https://api.devnet.solana.com
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signerFromFile } from '@solana/kit-plugin-signer';
import { solanaRpc } from '@solana/kit-plugin-rpc';
import {
  AccountRole,
  address,
  createClient,
  createKeyPairSignerFromBytes,
  fetchEncodedAccount,
  formatDecimalFixedPoint,
  getAddressDecoder,
  getU64Decoder,
  isSolanaError,
  lamports,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_COMPUTE_LIMIT,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  lamportsToSol,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type TransactionSigner,
} from '@solana/kit';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Anchor account discriminator, 8 bytes. */
const ACCOUNT_DISCRIMINATOR_LEN = 8;
/** `Wall` fields: admin pubkey (32) + count u64 (8). Matches `Wall::INIT_SPACE`. */
const WALL_INIT_SPACE = 32 + 8;
/** Bytes allocated by `initialize_wall`: discriminator + `Wall::INIT_SPACE`. */
export const WALL_ACCOUNT_SPACE = ACCOUNT_DISCRIMINATOR_LEN + WALL_INIT_SPACE;

/** One signature costs 5_000 lamports. initialize_wall has two signers. */
const SIGNATURE_FEE_LAMPORTS = 5_000n;
const SIGNER_COUNT = 2n;
/** Priority fee placed on the v1 transaction, in total lamports. */
const PRIORITY_FEE_LAMPORTS = 5_000n;
/** Extra lamports so a base-fee change does not fail the balance check. */
const FEE_BUFFER_LAMPORTS = 20_000n;

export const DEFAULT_RPC_URL = 'https://api.devnet.solana.com';
export const DEFAULT_WALLET_PATH = join(homedir(), '.config', 'solana', 'id.json');
export const DEFAULT_WALL_KEYPAIR_PATH = join(REPO_ROOT, 'keys', 'wall.json');
const WALL_ADDRESS_PATH = join(REPO_ROOT, 'keys', 'wall-address.txt');
const ANCHOR_TOML_PATH = join(REPO_ROOT, 'Anchor.toml');

/** `initialize_wall` discriminator from target/idl/wall.json. No instruction args. */
export const INITIALIZE_WALL_DISCRIMINATOR = new Uint8Array([92, 123, 174, 60, 113, 154, 163, 108]);
/** `Wall` account discriminator from the same IDL. */
export const WALL_ACCOUNT_DISCRIMINATOR = new Uint8Array([246, 132, 243, 249, 165, 137, 54, 35]);

const SYSTEM_PROGRAM_ADDRESS = address('11111111111111111111111111111111');
const SOLANA_KEYPAIR_LEN = 64;
const ED25519_PKCS8_HEADER_LEN = 16;
const ED25519_SPKI_HEADER_LEN = 12;

export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InitError';
  }
}

export class MissingKeypairError extends InitError {
  constructor(filePath: string) {
    super(`No keypair at ${filePath}`);
    this.name = 'MissingKeypairError';
  }
}

export type InitArgs = {
  allowMainnet: boolean;
  dryRun: boolean;
  keypairPath: string;
  rpcUrl: string;
  walletPath: string;
};

export function parseArgs(argv: readonly string[]): InitArgs {
  const args: InitArgs = {
    allowMainnet: false,
    dryRun: false,
    keypairPath: DEFAULT_WALL_KEYPAIR_PATH,
    rpcUrl: DEFAULT_RPC_URL,
    walletPath: DEFAULT_WALLET_PATH,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (flag === '--mainnet') {
      args.allowMainnet = true;
      continue;
    }
    if (flag === '--help' || flag === '-h') {
      console.log(
        [
          'Usage: npm run initialize-wall -- [--dry-run] [--wallet <path>] [--rpc <url>] [--keypair <path>]',
          '',
          '  --dry-run          simulate initialize_wall and do not send it',
          '  --wallet <path>    admin keypair JSON (default: ~/.config/solana/id.json)',
          '  --rpc <url>        RPC endpoint (default: devnet)',
          '  --keypair <path>   wall account keypair JSON (default: keys/wall.json)',
          '  --mainnet          allow an RPC URL that contains "mainnet"',
        ].join('\n'),
      );
      process.exit(0);
    }
    const value = argv[i + 1];
    if (flag === '--wallet' || flag === '--rpc' || flag === '--keypair') {
      if (value === undefined || value.startsWith('--')) {
        throw new InitError(`${flag} needs a value`);
      }
      if (flag === '--wallet') args.walletPath = expandHome(value);
      if (flag === '--rpc') args.rpcUrl = value;
      if (flag === '--keypair') args.keypairPath = expandHome(value);
      i += 1;
      continue;
    }
    throw new InitError(`Unknown argument: ${flag ?? ''}`);
  }

  if (!args.allowMainnet && args.rpcUrl.toLowerCase().includes('mainnet')) {
    throw new InitError('Refusing a mainnet RPC. This script is for devnet. Pass --mainnet to override.');
  }
  return args;
}

/** Reads `wall = "..."` under `[programs.devnet]` in Anchor.toml. */
export function readDevnetProgramId(anchorToml: string): Address {
  let inDevnet = false;
  for (const rawLine of anchorToml.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inDevnet = line === '[programs.devnet]';
      continue;
    }
    if (!inDevnet || line.startsWith('#') || line.length === 0) continue;
    const match = /^wall\s*=\s*"([^"]+)"/.exec(line);
    if (match?.[1]) return address(match[1]);
  }
  throw new InitError('Anchor.toml has no wall program id under [programs.devnet]');
}

export function buildInitializeWallInstruction(
  programId: Address,
  admin: TransactionSigner,
  wall: TransactionSigner,
): Instruction {
  const wallAccount: AccountSignerMeta = {
    address: wall.address,
    role: AccountRole.WRITABLE_SIGNER,
    signer: wall,
  };
  const adminAccount: AccountSignerMeta = {
    address: admin.address,
    role: AccountRole.WRITABLE_SIGNER,
    signer: admin,
  };
  return {
    programAddress: programId,
    accounts: [wallAccount, adminAccount, { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY }],
    data: INITIALIZE_WALL_DISCRIMINATOR,
  };
}

export type DecodedWall = {
  admin: Address;
  count: bigint;
};

export type SimulationLogInput = {
  err: unknown;
  logs: readonly string[] | null;
  unitsConsumed?: bigint | null;
};

/** Renders a `simulateTransaction` result, including an empty log list. */
export function formatSimulationLogs(result: SimulationLogInput): string {
  const lines = ['Simulation'];
  if (result.unitsConsumed != null) {
    lines.push(`  compute units: ${result.unitsConsumed}`);
  }
  if (result.err != null) {
    lines.push(`  error: ${formatSimulationError(result.err)}`);
  }
  if (result.logs == null || result.logs.length === 0) {
    lines.push('  logs: (none)');
  } else {
    lines.push('  logs:');
    for (const log of result.logs) {
      lines.push(`    ${log}`);
    }
  }
  return lines.join('\n');
}

/**
 * Pulls program logs out of a Kit simulation or preflight error.
 * Walks `cause` because the estimator wraps the simulation failure.
 */
export function simulationLogsFromError(cause: unknown): SimulationLogInput | undefined {
  if (
    isSolanaError(cause, SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS) ||
    isSolanaError(cause, SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_COMPUTE_LIMIT) ||
    isSolanaError(cause, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)
  ) {
    return {
      err: cause.cause ?? cause.message,
      logs: cause.context.logs,
      unitsConsumed: cause.context.unitsConsumed,
    };
  }
  if (cause instanceof Error && cause.cause !== undefined) {
    return simulationLogsFromError(cause.cause);
  }
  return undefined;
}

function formatSimulationError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function decodeWallAccount(data: Uint8Array): DecodedWall {
  if (data.byteLength < WALL_ACCOUNT_SPACE) {
    throw new InitError(`Wall account is ${data.byteLength} bytes, expected at least ${WALL_ACCOUNT_SPACE}`);
  }
  const discriminator = data.subarray(0, ACCOUNT_DISCRIMINATOR_LEN);
  if (!bytesEqual(discriminator, WALL_ACCOUNT_DISCRIMINATOR)) {
    throw new InitError('Account is owned by the wall program but is not a Wall account');
  }
  return {
    admin: getAddressDecoder().decode(data.subarray(ACCOUNT_DISCRIMINATOR_LEN, ACCOUNT_DISCRIMINATOR_LEN + 32)),
    count: getU64Decoder().decode(data.subarray(ACCOUNT_DISCRIMINATOR_LEN + 32, WALL_ACCOUNT_SPACE)),
  };
}

/** Writes a Solana CLI-compatible 64-byte keypair JSON file, mode 0600. */
export function writeNewKeypairFile(filePath: string): void {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  if (!(pkcs8 instanceof Uint8Array) || !(spki instanceof Uint8Array)) {
    throw new InitError('Failed to export the new wall keypair');
  }
  if (pkcs8.byteLength <= ED25519_PKCS8_HEADER_LEN || spki.byteLength <= ED25519_SPKI_HEADER_LEN) {
    throw new InitError('Unexpected ed25519 key encoding');
  }
  const secret = new Uint8Array(SOLANA_KEYPAIR_LEN);
  secret.set(pkcs8.subarray(pkcs8.byteLength - 32), 0);
  secret.set(spki.subarray(spki.byteLength - 32), 32);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(Array.from(secret))}\n`, { mode: 0o600 });
}

export async function loadKeypairFile(filePath: string): Promise<KeyPairSigner> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (cause) {
    if (isEnoent(cause)) throw new MissingKeypairError(filePath);
    const reason = cause instanceof Error ? cause.message : 'unreadable';
    throw new InitError(`Cannot read keypair ${filePath}: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : 'invalid JSON';
    throw new InitError(`Cannot read keypair ${filePath}: ${reason}`);
  }
  if (!Array.isArray(parsed) || parsed.length !== SOLANA_KEYPAIR_LEN) {
    throw new InitError(`${filePath} is not a 64-byte Solana keypair JSON array`);
  }
  const bytes = new Uint8Array(SOLANA_KEYPAIR_LEN);
  for (let i = 0; i < parsed.length; i += 1) {
    const byte = parsed[i];
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new InitError(`${filePath} contains a non-byte at index ${i}`);
    }
    bytes[i] = byte;
  }
  return createKeyPairSignerFromBytes(bytes);
}

function isEnoent(cause: unknown): boolean {
  return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

function formatSol(value: bigint): string {
  const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
  return formatDecimalFixedPoint(formatter, lamportsToSol(lamports(value)));
}

function writeAddressFile(wallAddress: Address): void {
  mkdirSync(dirname(WALL_ADDRESS_PATH), { recursive: true });
  writeFileSync(WALL_ADDRESS_PATH, `${wallAddress}\n`, { mode: 0o644 });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const programId = readDevnetProgramId(readFileSync(ANCHOR_TOML_PATH, 'utf8'));

  let wall: KeyPairSigner;
  try {
    wall = await loadKeypairFile(args.keypairPath);
  } catch (cause) {
    if (!(cause instanceof MissingKeypairError)) throw cause;
    writeNewKeypairFile(args.keypairPath);
    wall = await loadKeypairFile(args.keypairPath);
    console.log(`Created wall keypair ${args.keypairPath}`);
  }

  const client = await createClient()
    .use(signerFromFile(args.walletPath))
    .use(
      solanaRpc({
        rpcUrl: args.rpcUrl,
        transactionConfig: {
          version: 1,
          priorityFeeLamports: lamports(PRIORITY_FEE_LAMPORTS),
        },
      }),
    );

  const admin = client.payer;
  console.log(`Cluster RPC: ${args.rpcUrl}`);
  console.log(`Program:     ${programId}`);
  console.log(`Admin:       ${admin.address}`);
  console.log(`Wall:        ${wall.address}`);

  const programAccount = await fetchEncodedAccount(client.rpc, programId);
  if (!programAccount.exists) {
    throw new InitError(
      `Program ${programId} is not deployed on this cluster. Deploy it, then rerun this script.`,
    );
  }
  if (!programAccount.executable) {
    throw new InitError(`${programId} exists but is not an executable program`);
  }

  const existing = await fetchEncodedAccount(client.rpc, wall.address);
  if (existing.exists) {
    if (existing.programAddress !== programId) {
      throw new InitError(
        `${wall.address} already exists and is owned by ${existing.programAddress}. Delete ${args.keypairPath} and rerun to pick a new wall address.`,
      );
    }
    const decoded = decodeWallAccount(existing.data);
    writeAddressFile(wall.address);
    console.log(`Wall is already initialized. admin=${decoded.admin} count=${decoded.count}`);
    console.log(`Address file: ${WALL_ADDRESS_PATH}`);
    return;
  }

  const rent = await client.getMinimumBalance(WALL_ACCOUNT_SPACE);
  const required = rent + SIGNATURE_FEE_LAMPORTS * SIGNER_COUNT + PRIORITY_FEE_LAMPORTS + FEE_BUFFER_LAMPORTS;
  const balanceResponse = await client.rpc.getBalance(admin.address).send();
  const balance = balanceResponse.value;
  if (balance < required) {
    throw new InitError(
      `Admin has ${formatSol(balance)} SOL. initialize_wall needs about ${formatSol(required)} SOL (rent ${formatSol(rent)}). Fund ${admin.address} at https://faucet.solana.com`,
    );
  }

  const instruction = buildInitializeWallInstruction(programId, admin, wall);
  const signed = await client.signTransaction([instruction]);
  const simulation = await client.rpc
    .simulateTransaction(signed.context.transactionBase64, {
      commitment: 'confirmed',
      encoding: 'base64',
      replaceRecentBlockhash: true,
      sigVerify: false,
    })
    .send();
  console.log(
    formatSimulationLogs({
      err: simulation.value.err,
      logs: simulation.value.logs,
      unitsConsumed: simulation.value.unitsConsumed,
    }),
  );
  if (simulation.value.err) {
    throw new InitError('Simulation failed. Transaction was not sent.');
  }
  if (args.dryRun) {
    console.log('Dry run: transaction was not sent.');
    console.log(`A real run will write ${WALL_ADDRESS_PATH}`);
    return;
  }

  const sent = await client.sendTransaction([instruction]);
  writeAddressFile(wall.address);
  const created = await fetchEncodedAccount(client.rpc, wall.address);
  if (!created.exists) {
    throw new InitError(`Transaction landed but wall account ${wall.address} is still missing`);
  }
  const decoded = decodeWallAccount(created.data);
  console.log(`Initialized wall in ${sent.context.signature}`);
  console.log(`admin=${decoded.admin} count=${decoded.count}`);
  console.log(`Address file: ${WALL_ADDRESS_PATH}`);
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((cause: unknown) => {
    const logs = simulationLogsFromError(cause);
    if (logs) console.error(formatSimulationLogs(logs));
    if (cause instanceof InitError) {
      console.error(cause.message);
    } else if (isSolanaError(cause)) {
      console.error(cause.message);
    } else if (cause instanceof Error) {
      console.error(cause.stack ?? cause.message);
    } else {
      console.error(cause);
    }
    process.exitCode = 1;
  });
}
