// Supported assets/networks for customer receiving wallets, with per-network address validation.
// Address book only: Island Pay never stores private keys or seed phrases and never sends funds from here.
const B58 = "[1-9A-HJ-NP-Za-km-z]";
const EVM = /^0x[a-fA-F0-9]{40}$/;
const RX: Record<string, RegExp> = {
  TRC20: new RegExp(`^T${B58}{33}$`),
  ERC20: EVM, BEP20: EVM, POLYGON: EVM, ARBITRUM: EVM, BASE: EVM,
  SOL: new RegExp(`^${B58}{32,44}$`),
  BTC: new RegExp(`^(?:[13]${B58}{25,34}|bc1[ac-hj-np-z02-9]{11,71})$`),
  LTC: new RegExp(`^(?:[LM3]${B58}{26,33}|ltc1[ac-hj-np-z02-9]{11,71})$`),
  DOGE: new RegExp(`^[DA9]${B58}{25,34}$`),
  XRP: new RegExp(`^r${B58}{24,34}$`),
};

export const NETWORK_NAMES: Record<string, string> = {
  TRC20: "TRON (TRC20)", ERC20: "Ethereum (ERC20)", BEP20: "BNB Smart Chain (BEP20)", POLYGON: "Polygon PoS",
  ARBITRUM: "Arbitrum One", BASE: "Base", SOL: "Solana (SPL)", BTC: "Bitcoin", LTC: "Litecoin", DOGE: "Dogecoin", XRP: "XRP Ledger",
};

export const ASSETS: Record<string, { name: string; networks: string[] }> = {
  USDT: { name: "Tether", networks: ["TRC20", "ERC20", "BEP20", "SOL", "POLYGON"] },
  BTC: { name: "Bitcoin", networks: ["BTC"] },
  ETH: { name: "Ethereum", networks: ["ERC20", "ARBITRUM", "BASE"] },
  USDC: { name: "USD Coin", networks: ["ERC20", "SOL", "BEP20", "POLYGON", "BASE", "ARBITRUM"] },
  BNB: { name: "BNB", networks: ["BEP20"] },
  SOL: { name: "Solana", networks: ["SOL"] },
  XRP: { name: "XRP", networks: ["XRP"] },
  LTC: { name: "Litecoin", networks: ["LTC"] },
  DOGE: { name: "Dogecoin", networks: ["DOGE"] },
  TRX: { name: "TRON", networks: ["TRC20"] },
};

export type WalletInput = { asset: string; network: string; address: string; memo: string | null };

/** Returns the normalized wallet or an error message. */
export function validateWallet(body: Record<string, any>): WalletInput | string {
  const asset = String(body.asset ?? "").trim().toUpperCase();
  const network = String(body.network ?? "").trim().toUpperCase();
  const address = String(body.address ?? "").trim();
  const a = ASSETS[asset];
  if (!a) return "Choose a supported cryptocurrency.";
  if (!a.networks.includes(network)) return `Choose a supported network for ${asset}.`;
  if (!address) return "Enter your wallet address.";
  if (address.split(/\s+/).length >= 6) return "That looks like a recovery phrase. Never share your seed phrase or private key — enter only your public receiving address.";
  if (/^(0x)?[a-fA-F0-9]{64}$/.test(address) || /^[5KL][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(address)) return "That looks like a private key. Never share it — enter only your public receiving address.";
  if (!RX[network].test(address)) return `This is not a valid ${NETWORK_NAMES[network]} address for ${asset}. Make sure you copied an address for the ${NETWORK_NAMES[network]} network.`;
  let memo: string | null = null;
  if (network === "XRP" && body.memo != null && String(body.memo).trim() !== "") {
    memo = String(body.memo).trim();
    if (!/^\d{1,10}$/.test(memo) || Number(memo) > 4294967295) return "Destination tag must be a number.";
  }
  return { asset, network, address, memo };
}

export const maskAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : "****");
