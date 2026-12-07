# SolCheck — 3-Second Solana Long-Tail Token Safety & Slippage Companion

Built for the **CoinGecko × Superteam Long Tail Solana Hackathon (Consumer Apps Track)**.

## What It Solves
Everyday Solana users swapping long-tail tokens face thin pools, sudden launchpad rugs, active Mint/Freeze authorities, and unexpected AMM slippage — yet raw block explorers and DEX terminals require 4 tabs and deep DeFi expertise to interpret.

**SolCheck** puts all the hard market + on-chain data work behind a 3-second consumer **Green / Amber / Red** verdict:
- **6-Point Safety Audit (0–100 Score):** Liquidity depth, pool age/maturity, 24h buy/sell order-flow balance, volume-to-liquidity turnover anomaly, Solana Mint/Freeze authority check, and Top-10 holder concentration.
- **Interactive Before-You-Swap Slippage Simulator:** Slide any trade size ($25–$10,000) to see estimated AMM price impact, slippage dollar cost, and clear routing advice before clicking through to Jupiter.
- **Live Solana Long-Tail Pulse:** Browse real-time trending and newly launched Solana pools powered by CoinGecko / GeckoTerminal and audit any pool in 1 click.
- **Shareable Token Audit Deep Links:** Every inspection updates `?mint=<address>` so users can share instant safety checks with friends.

## How CoinGecko API & Solana Are Used
- **CoinGecko API (`api.coingecko.com/api/v3/simple/price`)**: Real-time SOL USD benchmark & 24h market change.
- **CoinGecko / GeckoTerminal Solana DEX API (`api.geckoterminal.com/api/v2/networks/solana/...`)**:
  - `tokens/{mint}/pools` for highest-liquidity pool discovery, reserve depth, 24h volume, and 24h buy/sell transaction counts.
  - `pools/{pool}/ohlcv/hour` for live 24-hour candlestick/price action rendering.
  - `trending_pools` and `new_pools` for live long-tail discovery.
- **Solana Mainnet JSON-RPC (`api.mainnet-beta.solana.com`)**:
  - `getAccountInfo (jsonParsed)` to verify on-chain SPL `mintAuthority` and `freezeAuthority`.
  - `getTokenLargestAccounts` to compute real-time Top-10 holder concentration.
- **Jupiter Swap Deep Links (`https://jup.ag/swap/SOL-{mint}`)**: Seamless handoff once a user validates safety and slippage.

## Run Locally
Zero build step, zero third-party runtime dependencies:
```bash
python3 -m http.server 8080
# open http://localhost:8080
```
