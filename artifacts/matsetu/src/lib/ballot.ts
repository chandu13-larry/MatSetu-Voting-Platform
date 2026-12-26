import { BrowserProvider, Contract, isAddress } from 'ethers';

const ELECTION_ABI = [
  'function castVote(uint256 candidateId) external',
  'function candidateCount() view returns (uint256)',
  'function candidates(uint256 candidateId) view returns (uint256 id, string name, uint256 voteCount)',
  'function votingOpen() view returns (bool)',
];

const SEPOLIA_PUBLIC_RPCS = [
  'https://ethereum-sepolia-rpc.publicnode.com',
  'https://sepolia.drpc.org',
];

const SEL_VOTING_OPEN = '0xa95824b4';
const SEL_CANDIDATE_COUNT = '0xa9a981a3';
const SEL_CANDIDATES = '0x3477ee2e';

type Eip1193Provider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  isMetaMask?: boolean;
  providers?: Eip1193Provider[];
};

export type WalletFailureKind = 'rejected' | 'cancelled' | 'duplicate' | 'contract' | 'unavailable';

export class WalletFailure extends Error {
  constructor(
    readonly kind: WalletFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'WalletFailure';
  }
}

const injectedProvider = (): Eip1193Provider => {
  const raw = window.ethereum as Eip1193Provider | undefined;
  if (!raw) {
    throw new WalletFailure(
      'unavailable',
      'MetaMask is not available. Install or unlock a compatible wallet to continue.',
    );
  }
  if (Array.isArray(raw.providers) && raw.providers.length > 0) {
    return raw.providers.find((item) => item.isMetaMask) ?? raw.providers[0];
  }
  return raw;
};

const withTimeout = <T,>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new WalletFailure('unavailable', message));
    }, ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });

const hexToUtf8 = (hex: string): string => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return new TextDecoder().decode(bytes);
};

const rpcEndpointsForChain = (chainId: number): string[] => {
  if (chainId === 11155111) return SEPOLIA_PUBLIC_RPCS;
  if (chainId === 31337) return ['http://127.0.0.1:8545'];
  return [];
};

const rpcRequest = async (
  chainId: number,
  method: string,
  params: unknown[],
): Promise<string> => {
  const endpoints = rpcEndpointsForChain(chainId);
  let lastError: unknown = new Error(`No public RPC endpoint configured for chain ID ${chainId}.`);

  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`RPC returned HTTP ${response.status}`);
      }
      const json = (await response.json()) as {
        result?: unknown;
        error?: { message?: string };
      };
      if (json.error) {
        throw new Error(json.error.message ?? 'RPC request failed.');
      }
      if (typeof json.result === 'string' && json.result.startsWith('0x')) {
        return json.result;
      }
      throw new Error('Unexpected RPC response.');
    } catch (cause) {
      lastError = cause;
    } finally {
      window.clearTimeout(timer);
    }
  }

  // Fallback to MetaMask only if public RPCs failed and the wallet is on the matching chain
  if (window.ethereum) {
    const wallet = injectedProvider();
    try {
      const walletChain = await withTimeout(
        wallet.request({ method: 'eth_chainId' }) as Promise<string>,
        5_000,
        'MetaMask did not respond while reading the network.',
      );
      if (typeof walletChain === 'string' && parseInt(walletChain, 16) === chainId) {
        const result = await withTimeout(
          wallet.request({ method, params }) as Promise<string>,
          8_000,
          'MetaMask did not respond while reading the contract.',
        );
        if (typeof result === 'string' && result.startsWith('0x')) {
          return result;
        }
      }
    } catch (cause) {
      lastError = cause;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new WalletFailure('unavailable', 'Could not reach the election network.');
};

const readOnChainSnapshot = async (contractAddress: string, chainId: number) => {
  const code = await rpcRequest(chainId, 'eth_getCode', [contractAddress, 'latest']);
  if (!code || code === '0x' || code === '0x0') {
    throw new WalletFailure(
      'unavailable',
      'No ballot contract is deployed at this address on the selected network.',
    );
  }

  const [countHex, openHex] = await Promise.all([
    rpcRequest(chainId, 'eth_call', [{ to: contractAddress, data: SEL_CANDIDATE_COUNT }, 'latest']),
    rpcRequest(chainId, 'eth_call', [{ to: contractAddress, data: SEL_VOTING_OPEN }, 'latest']),
  ]);

  const cleanCount = countHex.slice(2);
  const cleanOpen = openHex.slice(2);
  if (cleanCount.length < 64 || cleanOpen.length < 64) {
    throw new WalletFailure(
      'unavailable',
      'Could not decode candidate details from the deployed contract.',
    );
  }

  const candidateCount = Number(BigInt(`0x${cleanCount.slice(0, 64)}`));
  const votingOpen = BigInt(`0x${cleanOpen.slice(0, 64)}`) !== 0n;

  const candidates = await Promise.all(
    Array.from({ length: candidateCount }, async (_, index) => {
      const id = index + 1;
      const calldata = `${SEL_CANDIDATES}${id.toString(16).padStart(64, '0')}`;
      const raw = (
        await rpcRequest(chainId, 'eth_call', [{ to: contractAddress, data: calldata }, 'latest'])
      ).slice(2);
      if (raw.length < 192) {
        throw new WalletFailure('contract', `Could not read candidate ${id} from the contract.`);
      }
      const strOffsetBytes = Number(BigInt(`0x${raw.slice(64, 128)}`));
      const lenStart = strOffsetBytes * 2;
      if (raw.length < lenStart + 64) {
        throw new WalletFailure('contract', `Candidate ${id} name data is malformed.`);
      }
      const strLenBytes = Number(BigInt(`0x${raw.slice(lenStart, lenStart + 64)}`));
      const dataStart = lenStart + 64;
      const nameHex = raw.slice(dataStart, dataStart + strLenBytes * 2);
      const name = hexToUtf8(nameHex).trim();
      if (!name) {
        throw new WalletFailure('contract', `Candidate ${id} has no name on the election contract.`);
      }
      return name;
    }),
  );

  return { candidateCount, votingOpen, candidates };
};

const errorText = (cause: unknown) => {
  if (!cause || typeof cause !== 'object') return String(cause ?? '');
  const error = cause as {
    code?: number | string;
    message?: string;
    shortMessage?: string;
    reason?: string;
    info?: { error?: { message?: string } };
  };
  return [
    error.message,
    error.shortMessage,
    error.reason,
    error.info?.error?.message,
    error.code,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
};

const isUserRejected = (cause: unknown) => {
  const error = cause as { code?: number | string };
  return (
    error?.code === 4001 ||
    error?.code === 'ACTION_REJECTED' ||
    errorText(cause).includes('user rejected')
  );
};

export const walletError = (cause: unknown, operation: 'connect' | 'sign') => {
  const code = (cause as { code?: number | string } | undefined)?.code;
  const text = errorText(cause);

  if (code === -32002 || text.includes('already pending')) {
    return new WalletFailure(
      'unavailable',
      'A MetaMask prompt is already waiting. Open the MetaMask extension icon (top right) or press Alt+Tab to approve it.',
    );
  }
  if (isUserRejected(cause)) {
    return new WalletFailure(
      operation === 'connect' ? 'rejected' : 'cancelled',
      operation === 'connect'
        ? 'Wallet connection was rejected. Connect a wallet to authorize this ballot.'
        : 'Ballot signing was cancelled. No ballot was submitted.',
    );
  }
  if (text.includes('already cast') || text.includes('already voted') || text.includes('voter already')) {
    return new WalletFailure(
      'duplicate',
      'This wallet has already cast a ballot in this election. The contract rejected a second vote.',
    );
  }
  if (text.includes('voting is closed') || text.includes('voting closed')) {
    return new WalletFailure('contract', 'This election is not accepting ballots right now.');
  }
  if (text.includes('candidate not found')) {
    return new WalletFailure('contract', 'That candidate is not available on the election contract.');
  }
  return new WalletFailure(
    'contract',
    operation === 'connect'
      ? 'The wallet could not be connected. Check MetaMask and try again.'
      : 'The ballot transaction was rejected by the wallet or election contract.',
  );
};

export const connectWallet = async () => {
  const provider = injectedProvider();
  try {
    const existing = (await withTimeout(
      provider.request({ method: 'eth_accounts' }) as Promise<string[]>,
      5_000,
      'MetaMask did not respond. Toggle MetaMask off and back on at chrome://extensions (or restart Chrome), then refresh this page.',
    )) ?? [];
    if (existing[0]) {
      return existing[0];
    }

    const accounts = (await withTimeout(
      provider.request({ method: 'eth_requestAccounts' }) as Promise<string[]>,
      30_000,
      'Timed out waiting for MetaMask. Check for a hidden popup (Alt+Tab) or restart Chrome, then try again.',
    )) ?? [];
    const account = accounts[0];
    if (!account) {
      throw new Error('No wallet account was returned.');
    }
    return account;
  } catch (cause) {
    if (cause instanceof WalletFailure) throw cause;
    throw walletError(cause, 'connect');
  }
};

export const loadBallotCandidates = async (
  contractAddress: string,
  expectedChainId: number,
  expectedCandidateCount: number,
) => {
  if (!isAddress(contractAddress) || !Number.isSafeInteger(expectedChainId) || expectedChainId < 1) {
    throw new WalletFailure('unavailable', 'This election is not connected to a deployed ballot contract yet.');
  }

  const snapshot = await readOnChainSnapshot(contractAddress, expectedChainId);
  if (snapshot.candidateCount !== expectedCandidateCount) {
    throw new WalletFailure(
      'contract',
      'The configured candidate count does not match the deployed election contract.',
    );
  }
  return snapshot.candidates;
};

export const castBallot = async (
  contractAddress: string,
  candidateId: number,
  expectedAccount: string,
  expectedChainId: number,
  expectedNetwork: string,
  expectedCandidates: string[],
) => {
  if (
    !isAddress(contractAddress) ||
    !Number.isSafeInteger(expectedChainId) ||
    expectedChainId < 1 ||
    expectedCandidates.length < 1
  ) {
    throw new WalletFailure(
      'unavailable',
      'This election is not connected to a deployed ballot contract yet.',
    );
  }

  try {
    const rawProvider = injectedProvider();
    let chainHex = await withTimeout(
      rawProvider.request({ method: 'eth_chainId' }) as Promise<string>,
      10_000,
      'MetaMask did not respond while checking your active network.',
    );

    if (parseInt(chainHex, 16) !== expectedChainId) {
      try {
        await withTimeout(
          rawProvider.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: `0x${expectedChainId.toString(16)}` }],
          }),
          20_000,
          `Switch MetaMask to ${expectedNetwork} (chain ID ${expectedChainId}) before casting this ballot.`,
        );
        chainHex = await withTimeout(
          rawProvider.request({ method: 'eth_chainId' }) as Promise<string>,
          5_000,
          'MetaMask did not respond after switching networks.',
        );
      } catch (switchCause) {
        if (switchCause instanceof WalletFailure) throw switchCause;
        throw new WalletFailure(
          'unavailable',
          `Switch MetaMask to ${expectedNetwork} (chain ID ${expectedChainId}) before casting this ballot.`,
        );
      }
      if (parseInt(chainHex, 16) !== expectedChainId) {
        throw new WalletFailure(
          'unavailable',
          `Switch MetaMask to ${expectedNetwork} (chain ID ${expectedChainId}) before casting this ballot.`,
        );
      }
    }

    const snapshot = await readOnChainSnapshot(contractAddress, expectedChainId);
    if (snapshot.candidateCount !== expectedCandidates.length) {
      throw new WalletFailure(
        'contract',
        'The configured candidate count does not match the deployed election contract.',
      );
    }
    for (let index = 0; index < expectedCandidates.length; index += 1) {
      if (snapshot.candidates[index] !== expectedCandidates[index]) {
        throw new WalletFailure(
          'contract',
          'The election candidate list changed. Refresh this page before casting a ballot.',
        );
      }
    }
    if (!snapshot.votingOpen) {
      throw new WalletFailure('contract', 'This election is not accepting ballots right now.');
    }
    if (candidateId < 1 || candidateId > snapshot.candidateCount) {
      throw new WalletFailure('contract', 'That candidate is not available on the election contract.');
    }

    const provider = new BrowserProvider(rawProvider as never);
    const signer = await provider.getSigner();
    const activeAccount = await signer.getAddress();
    if (activeAccount.toLowerCase() !== expectedAccount.toLowerCase()) {
      throw new WalletFailure(
        'unavailable',
        'The active MetaMask account changed. Reconnect the wallet that passed identity verification.',
      );
    }
    const contract = new Contract(contractAddress, ELECTION_ABI, signer);
    const transaction = await contract.castVote(candidateId);
    const receipt = await transaction.wait(1, 120_000);
    if (!receipt || receipt.status === 0) {
      throw new Error('The election contract did not confirm the ballot.');
    }
    return {
      hash: transaction.hash as string,
      account: await signer.getAddress(),
    };
  } catch (cause) {
    if (cause instanceof WalletFailure) throw cause;
    throw walletError(cause, 'sign');
  }
};