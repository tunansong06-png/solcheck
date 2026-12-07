/**
 * SolCheck — Live Solana Long-Tail Token Safety & Slippage Companion
 * Live Data Sources:
 *   1. CoinGecko Simple Price API (SOL benchmark & ecosystem prices)
 *   2. GeckoTerminal (by CoinGecko) Solana DEX Pools, Trending, New Pools & OHLCV API
 *   3. Solana Mainnet JSON-RPC (Mint Authority, Freeze Authority, Top-10 Holder Share)
 */

const CG_SIMPLE = "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true";
const GT_BASE = "https://api.geckoterminal.com/api/v2/networks/solana";
const SOLANA_RPC = "https://solana-rpc.publicnode.com";

const state = {
  currentMint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  currentPool: null,
  rpcData: null,
  tradeUsd: 500,
  feedMode: "trending",
  poolsCache: { trending: [], new: [] }
};

const $ = (id) => document.getElementById(id);

function fmtUsd(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n === 0) return "$0";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.001) return `$${n.toFixed(6)}`;
  return `$${n.toExponential(3)}`;
}

function fmtAge(isoDate) {
  if (!isoDate) return "Unknown age";
  const hrs = (Date.now() - new Date(isoDate).getTime()) / 3600000;
  if (hrs < 1) return `${Math.max(1, Math.round(hrs * 60))}m old`;
  if (hrs < 48) return `${hrs.toFixed(1)}h old`;
  return `${Math.floor(hrs / 24)}d old`;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

// ---------- Live API Fetchers ----------
async function fetchSolBenchmark() {
  try {
    const r = await fetch(CG_SIMPLE);
    if (!r.ok) return;
    const j = await r.json();
    const sol = j.solana;
    if (!sol) return;
    const chg = Number(sol.usd_24h_change || 0);
    $("sol-ticker").textContent = `SOL $${Number(sol.usd).toFixed(2)} (${chg >= 0 ? "+" : ""}${chg.toFixed(1)}%)`;
  } catch {
    $("sol-ticker").textContent = "SOL Mainnet Live";
  }
}

async function fetchSolanaRpcAudit(mint) {
  const result = { ok: false, mintAuthority: null, freezeAuthority: null, decimals: null, supplyUi: null, top10Pct: null };
  try {
    const accRes = await fetch(SOLANA_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "jsonParsed" }] })
    });
    if (accRes.ok) {
      const accJson = await accRes.json();
      const parsed = accJson?.result?.value?.data?.parsed?.info;
      if (parsed) {
        result.ok = true;
        result.mintAuthority = parsed.mintAuthority || null;
        result.freezeAuthority = parsed.freezeAuthority || null;
        result.decimals = parsed.decimals;
        result.supplyUi = Number(parsed.supply) / Math.pow(10, parsed.decimals || 0);
      }
    }
  } catch {}
  try {
    const holdersRes = await fetch(SOLANA_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getTokenLargestAccounts", params: [mint] })
    });
    if (holdersRes.ok) {
      const holdJson = await holdersRes.json();
      const list = holdJson?.result?.value;
      if (Array.isArray(list) && result.supplyUi > 0) {
        const top10Sum = list.slice(0, 10).reduce((acc, x) => acc + Number(x.uiAmount || 0), 0);
        result.top10Pct = Math.min(100, (top10Sum / result.supplyUi) * 100);
      }
    }
  } catch {}
  return result;
}

async function fetchTokenTopPool(mint) {
  const r = await fetch(`${GT_BASE}/tokens/${encodeURIComponent(mint)}/pools?page=1`, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`CoinGecko / GeckoTerminal returned HTTP ${r.status}`);
  const j = await r.json();
  const pools = j.data || [];
  if (!pools.length) throw new Error("No active Solana DEX pools found for this mint address.");
  // Pick highest liquidity pool
  pools.sort((a, b) => Number(b.attributes?.reserve_in_usd || 0) - Number(a.attributes?.reserve_in_usd || 0));
  return pools[0];
}

async function fetchPoolOhlcv(poolAddress) {
  try {
    const r = await fetch(`${GT_BASE}/pools/${encodeURIComponent(poolAddress)}/ohlcv/hour?aggregate=1&limit=24`, { headers: { Accept: "application/json" } });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.data?.attributes?.ohlcv_list || []).reverse();
  } catch {
    return [];
  }
}

// ---------- Safety Scoring Engine ----------
function computeSafetyAudit(poolAttr, rpc) {
  const liq = Number(poolAttr.reserve_in_usd || 0);
  const vol24 = Number(poolAttr.volume_usd?.h24 || 0);
  const buys = Number(poolAttr.transactions?.h24?.buys || 0);
  const sells = Number(poolAttr.transactions?.h24?.sells || 0);
  const totalTx = buys + sells;
  const ageHrs = poolAttr.pool_created_at ? (Date.now() - new Date(poolAttr.pool_created_at).getTime()) / 3600000 : 999;

  const checks = [];
  let score = 100;

  // 1. Liquidity Depth
  if (liq >= 250000) {
    checks.push({ title: "Liquidity Depth", status: "pass", badge: "STRONG", desc: `${fmtUsd(liq)} in top pool supports healthy consumer swaps.` });
  } else if (liq >= 30000) {
    score -= 18;
    checks.push({ title: "Liquidity Depth", status: "warn", badge: "MODERATE", desc: `${fmtUsd(liq)} pool — keep trade sizes modest to avoid slippage.` });
  } else {
    score -= 38;
    checks.push({ title: "Liquidity Depth", status: "fail", badge: "THIN", desc: `Only ${fmtUsd(liq)} locked — extreme slippage & rug risk.` });
  }

  // 2. Pool Maturity / Age
  if (ageHrs >= 168) {
    checks.push({ title: "Pool Maturity", status: "pass", badge: fmtAge(poolAttr.pool_created_at), desc: "Survived beyond initial 7-day launchpad churn window." });
  } else if (ageHrs >= 24) {
    score -= 12;
    checks.push({ title: "Pool Maturity", status: "warn", badge: fmtAge(poolAttr.pool_created_at), desc: "Young pool (<7d). Treat as high-volatility long-tail asset." });
  } else {
    score -= 26;
    checks.push({ title: "Pool Maturity", status: "fail", badge: fmtAge(poolAttr.pool_created_at), desc: "Brand-new pool (<24h). Highest risk of sudden liquidity pull." });
  }

  // 3. Buy / Sell Order Flow Balance
  const buyRatio = totalTx > 0 ? buys / totalTx : 0.5;
  if (totalTx >= 20 && buyRatio >= 0.35 && buyRatio <= 0.85) {
    checks.push({ title: "Order Flow Balance", status: "pass", badge: `${Math.round(buyRatio * 100)}% buys`, desc: `${buys} buys vs ${sells} sells (24h) — organic two-sided trading.` });
  } else if (totalTx < 10) {
    score -= 14;
    checks.push({ title: "Order Flow Balance", status: "warn", badge: "LOW ACTIVITY", desc: `Only ${totalTx} trades in 24h — exit liquidity may be slow.` });
  } else {
    score -= 16;
    checks.push({ title: "Order Flow Balance", status: "warn", badge: `${Math.round(buyRatio * 100)}% buys`, desc: `Skewed flow (${buys}B / ${sells}S). Watch for honeypot or dump spikes.` });
  }

  // 4. Volume-to-Liquidity Anomaly
  const vlRatio = liq > 0 ? vol24 / liq : 0;
  if (vlRatio <= 15) {
    checks.push({ title: "Vol / Liquidity Ratio", status: "pass", badge: `${vlRatio.toFixed(1)}x`, desc: "Turnover is proportionate to pool depth." });
  } else {
    score -= 10;
    checks.push({ title: "Vol / Liquidity Ratio", status: "warn", badge: `${vlRatio.toFixed(1)}x`, desc: "Very high turnover vs liquidity — expect sharp candle wicks." });
  }

  // 5. Solana Mint & Freeze Authority (On-Chain RPC)
  if (rpc && rpc.ok) {
    if (!rpc.mintAuthority && !rpc.freezeAuthority) {
      checks.push({ title: "Solana Authorities", status: "pass", badge: "REVOKED", desc: "Both Mint and Freeze authorities are renounced on-chain." });
    } else {
      const active = [rpc.mintAuthority ? "Mint" : null, rpc.freezeAuthority ? "Freeze" : null].filter(Boolean).join(" & ");
      score -= rpc.freezeAuthority ? 25 : 15;
      checks.push({ title: "Solana Authorities", status: "fail", badge: `${active} ACTIVE`, desc: `Creator still controls ${active} authority on Solana mainnet.` });
    }

    // 6. Top-10 Holder Concentration
    if (rpc.top10Pct !== null) {
      if (rpc.top10Pct <= 35) {
        checks.push({ title: "Top-10 Holders", status: "pass", badge: `${rpc.top10Pct.toFixed(1)}%`, desc: "Healthy holder distribution across top accounts." });
      } else if (rpc.top10Pct <= 60) {
        score -= 10;
        checks.push({ title: "Top-10 Holders", status: "warn", badge: `${rpc.top10Pct.toFixed(1)}%`, desc: "Moderate concentration (may include DEX LP/treasury vaults)." });
      } else {
        score -= 20;
        checks.push({ title: "Top-10 Holders", status: "fail", badge: `${rpc.top10Pct.toFixed(1)}%`, desc: "Heavy concentration in top 10 accounts — verify LP lock." });
      }
    } else {
      checks.push({ title: "Top-10 Holders", status: "warn", badge: "UNAVAILABLE", desc: "RPC holder snapshot unavailable; check Solscan holders tab." });
    }
  } else {
    checks.push({ title: "Solana Authorities", status: "warn", badge: "RPC BUSY", desc: "Public Solana RPC rate-limited — inspect authorities on Solscan." });
    checks.push({ title: "Top-10 Holders", status: "warn", badge: "RPC BUSY", desc: "Verify top holder share directly on Solscan before large swaps." });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const tier = score >= 75 ? "green" : score >= 48 ? "amber" : "red";
  const label = tier === "green" ? "HEALTHY LIQUIDITY" : tier === "amber" ? "CAUTION — LONG TAIL" : "HIGH RISK";
  const summary = tier === "green"
    ? "Strong pool depth and balanced 24h order flow. Standard swap sizing is well-supported."
    : tier === "amber"
      ? "Tradeable long-tail Solana token with moderate risk signals. Keep order size small relative to pool depth."
      : "Multiple high-risk signals detected (thin liquidity, young pool, or active authorities). Verify carefully before swapping.";

  return { score, tier, label, summary, checks };
}

// ---------- Canvas OHLCV Chart ----------
function drawOhlcvChart(ohlcv) {
  const canvas = $("price-chart");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  if (!ohlcv || ohlcv.length < 2) {
    ctx.fillStyle = "#8b9bb0";
    ctx.font = "13px monospace";
    ctx.fillText("Hourly OHLCV chart unavailable for this newly created pool.", 18, H / 2);
    $("chart-range").textContent = "--";
    return;
  }

  const closes = ohlcv.map(c => Number(c[4]));
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const span = max - min || min * 0.01 || 1;
  $("chart-range").textContent = `24h Low ${fmtUsd(min)} · High ${fmtUsd(max)}`;

  const padX = 12;
  const padY = 16;
  const isUp = closes[closes.length - 1] >= closes[0];
  const stroke = isUp ? "#14f195" : "#ef4444";

  // Subtle horizontal grid
  ctx.strokeStyle = "rgba(139,155,176,0.14)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i++) {
    const y = padY + ((H - padY * 2) * i) / 3;
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(W - padX, y);
    ctx.stroke();
  }

  // Price line + area fill
  ctx.beginPath();
  closes.forEach((p, idx) => {
    const x = padX + (idx / (closes.length - 1)) * (W - padX * 2);
    const y = H - padY - ((p - min) / span) * (H - padY * 2);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2.4;
  ctx.stroke();

  ctx.lineTo(W - padX, H - padY);
  ctx.lineTo(padX, H - padY);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padY, 0, H - padY);
  grad.addColorStop(0, isUp ? "rgba(20,241,149,0.22)" : "rgba(239,68,68,0.22)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = grad;
  ctx.fill();
}

// ---------- AMM Price Impact Simulator ----------
function updateSimulator() {
  const usd = Number(state.tradeUsd || 500);
  $("trade-usd-label").textContent = `$${usd.toLocaleString()}`;
  const attr = state.currentPool?.attributes;
  if (!attr) return;

  const price = Number(attr.base_token_price_usd || 0);
  const reserveUsd = Number(attr.reserve_in_usd || 0);
  // Constant-product AMM single-sided reserve is ~half of total pool USD
  const quoteReserve = Math.max(1, reserveUsd / 2);
  const impactPct = (usd / (quoteReserve + usd)) * 100;
  const estLoss = usd * (impactPct / 100);
  const effectivePrice = price * (1 + impactPct / 100);
  const estTokens = effectivePrice > 0 ? usd / effectivePrice : 0;

  $("sim-tokens").textContent = estTokens >= 1000 ? Math.round(estTokens).toLocaleString() : estTokens.toFixed(4);
  $("sim-impact").textContent = `${impactPct.toFixed(2)}%`;
  $("sim-impact").style.color = impactPct >= 3 ? "var(--red)" : impactPct >= 1 ? "var(--amber)" : "var(--green)";
  $("sim-loss").textContent = `~$${estLoss.toFixed(2)}`;

  if (impactPct < 0.5) {
    $("sim-advice").textContent = "Clean single swap";
    $("sim-advice").style.color = "var(--green)";
  } else if (impactPct < 2.5) {
    $("sim-advice").textContent = "Use Jupiter split routing";
    $("sim-advice").style.color = "var(--amber)";
  } else {
    $("sim-advice").textContent = "Split order (high impact!)";
    $("sim-advice").style.color = "var(--red)";
  }
}

// ---------- Render Token Analysis ----------
async function inspectMint(mintAddress, preloadedPool = null) {
  const mint = String(mintAddress || "").trim();
  if (!mint) return;
  state.currentMint = mint;
  $("mint-input").value = mint;
  $("token-name").textContent = "Auditing token...";
  $("token-mint-display").textContent = mint;
  $("verdict-summary").textContent = "Querying CoinGecko DEX liquidity, hourly OHLCV, and Solana Mainnet RPC...";

  try {
    const [pool, rpc] = await Promise.all([
      preloadedPool ? Promise.resolve(preloadedPool) : fetchTokenTopPool(mint),
      fetchSolanaRpcAudit(mint)
    ]);
    state.currentPool = pool;
    state.rpcData = rpc;

    const attr = pool.attributes;
    const poolAddr = attr.address;
    const ohlcv = await fetchPoolOhlcv(poolAddr);

    const audit = computeSafetyAudit(attr, rpc);
    const chg24 = Number(attr.price_change_percentage?.h24 || 0);
    const buys = Number(attr.transactions?.h24?.buys || 0);
    const sells = Number(attr.transactions?.h24?.sells || 0);
    const liq = Number(attr.reserve_in_usd || 0);
    const vol = Number(attr.volume_usd?.h24 || 0);

    $("token-name").textContent = attr.name || "Solana Pool";
    const vb = $("verdict-badge");
    vb.textContent = audit.label;
    vb.className = `verdict-badge badge-${audit.tier}`;

    const ring = $("score-ring");
    ring.className = `score-ring ${audit.tier}`;
    $("score-number").textContent = String(audit.score);
    $("verdict-summary").textContent = audit.summary;

    $("m-price").textContent = fmtUsd(attr.base_token_price_usd);
    $("m-change").textContent = `${chg24 >= 0 ? "+" : ""}${chg24.toFixed(2)}% (24h)`;
    $("m-change").style.color = chg24 >= 0 ? "var(--green)" : "var(--red)";
    $("m-liq").textContent = fmtUsd(liq);
    $("m-dex").textContent = pool.relationships?.dex?.data?.id || "Solana DEX";
    $("m-vol").textContent = fmtUsd(vol);
    $("m-vol-ratio").textContent = liq > 0 ? `${(vol / liq).toFixed(1)}x liq` : "--";
    $("m-txns").textContent = `${buys}B / ${sells}S`;
    $("m-age").textContent = fmtAge(attr.pool_created_at);

    $("checks-list").innerHTML = audit.checks.map(c => `
      <div class="check-item">
        <div class="check-head">
          <span>${esc(c.title)}</span>
          <span class="check-${c.status}">${esc(c.badge)}</span>
        </div>
        <div class="check-desc">${esc(c.desc)}</div>
      </div>
    `).join("");

    // RPC Card
    if (rpc.ok) {
      $("rpc-mint-auth").textContent = rpc.mintAuthority ? "ACTIVE (Risk)" : "Revoked ✓";
      $("rpc-mint-auth").style.color = rpc.mintAuthority ? "var(--red)" : "var(--green)";
      $("rpc-freeze-auth").textContent = rpc.freezeAuthority ? "ACTIVE (Risk)" : "Revoked ✓";
      $("rpc-freeze-auth").style.color = rpc.freezeAuthority ? "var(--red)" : "var(--green)";
      $("rpc-top10").textContent = rpc.top10Pct !== null ? `${rpc.top10Pct.toFixed(1)}%` : "N/A";
      $("rpc-supply").textContent = `${rpc.decimals} dec · ${rpc.supplyUi >= 1e9 ? (rpc.supplyUi / 1e9).toFixed(2) + "B" : rpc.supplyUi >= 1e6 ? (rpc.supplyUi / 1e6).toFixed(1) + "M" : Math.round(rpc.supplyUi).toLocaleString()}`;
    } else {
      $("rpc-mint-auth").textContent = "RPC rate-limited";
      $("rpc-freeze-auth").textContent = "Check Solscan";
      $("rpc-top10").textContent = "Check Solscan";
      $("rpc-supply").textContent = "--";
    }

    $("btn-jup").href = `https://jup.ag/swap/SOL-${encodeURIComponent(mint)}`;
    $("btn-explorer").href = `https://solscan.io/token/${encodeURIComponent(mint)}`;

    drawOhlcvChart(ohlcv);
    updateSimulator();

    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set("mint", mint);
    window.history.replaceState({}, "", nextUrl);
  } catch (err) {
    $("token-name").textContent = "Unable to load token";
    $("verdict-badge").textContent = "ERROR";
    $("verdict-badge").className = "verdict-badge badge-red";
    $("verdict-summary").textContent = err.message || "Check that you entered a valid Solana SPL token mint address.";
  }
}

// ---------- Live Trending & New Pools Feeds ----------
async function loadFeeds(mode = "trending") {
  state.feedMode = mode;
  const grid = $("pool-feed-grid");
  grid.innerHTML = `<div class="pool-card">Loading live Solana ${mode} pools from CoinGecko / GeckoTerminal...</div>`;
  try {
    const endpoint = mode === "new" ? `${GT_BASE}/new_pools?page=1` : `${GT_BASE}/trending_pools?page=1`;
    const r = await fetch(endpoint, { headers: { Accept: "application/json" } });
    const j = await r.json();
    const pools = (j.data || []).slice(0, 9);
    state.poolsCache[mode] = pools;

    grid.innerHTML = pools.map((p, idx) => {
      const a = p.attributes || {};
      const chg = Number(a.price_change_percentage?.h24 || 0);
      const mintId = (p.relationships?.base_token?.data?.id || "").replace(/^solana_/, "");
      return `
        <div class="pool-card" data-pool-idx="${idx}" data-mint="${esc(mintId)}">
          <div class="pool-card-top">
            <span class="pool-pair">${esc((a.name || "Pool").slice(0, 22))}</span>
            <span class="pool-chg ${chg >= 0 ? "up" : "down"}">${chg >= 0 ? "+" : ""}${chg.toFixed(1)}%</span>
          </div>
          <div class="pool-meta">
            <span>Liq ${fmtUsd(a.reserve_in_usd)}</span>
            <span>Vol ${fmtUsd(a.volume_usd?.h24)}</span>
            <span>${fmtAge(a.pool_created_at)}</span>
          </div>
        </div>
      `;
    }).join("");

    grid.querySelectorAll(".pool-card[data-mint]").forEach(card => {
      card.addEventListener("click", () => {
        const mint = card.dataset.mint;
        const pool = state.poolsCache[mode][Number(card.dataset.poolIdx)];
        if (mint) {
          inspectMint(mint, pool);
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="pool-card">Could not load live pools (${esc(err.message)}). Click Refresh to retry.</div>`;
  }
}

// ---------- Init ----------
document.addEventListener("DOMContentLoaded", () => {
  fetchSolBenchmark();
  const params = new URLSearchParams(window.location.search);
  const initialMint = params.get("mint") || state.currentMint;
  inspectMint(initialMint);
  loadFeeds("trending");

  $("search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    inspectMint($("mint-input").value);
  });

  document.querySelectorAll(".chip[data-mint]").forEach(btn => {
    btn.addEventListener("click", () => inspectMint(btn.dataset.mint));
  });

  $("trade-slider").addEventListener("input", (e) => {
    state.tradeUsd = Number(e.target.value);
    updateSimulator();
  });

  document.querySelectorAll(".chip-sm[data-amt]").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".chip-sm[data-amt]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.tradeUsd = Number(btn.dataset.amt);
      $("trade-slider").value = String(state.tradeUsd);
      updateSimulator();
    });
  });

  document.querySelectorAll(".feed-tabs .chip[data-feed]").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".feed-tabs .chip[data-feed]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      loadFeeds(btn.dataset.feed);
    });
  });

  $("btn-refresh-feeds").addEventListener("click", () => loadFeeds(state.feedMode));

  $("btn-copy-link").addEventListener("click", () => {
    navigator.clipboard.writeText(window.location.href).then(() => {
      $("btn-copy-link").textContent = "Link Copied!";
      setTimeout(() => { $("btn-copy-link").textContent = "Copy Share Link"; }, 1400);
    });
  });

  // Load Live Long-Tail Survival Research Study (New Pools vs Trending Pools)
  loadLongTailStudy();

  $("btn-export-study").addEventListener("click", () => {
    const md = state.lastStudyMarkdown || "# Solana Long-Tail Study\nLoading...";
    navigator.clipboard.writeText(md).then(() => {
      $("btn-export-study").textContent = "Copied Markdown!";
      setTimeout(() => { $("btn-export-study").textContent = "Copy Research Markdown"; }, 1500);
    });
  });
});

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function loadLongTailStudy() {
  try {
    const [trRes, nwRes] = await Promise.all([
      fetch(`${GT_BASE}/trending_pools?page=1`, { headers: { Accept: "application/json" } }),
      fetch(`${GT_BASE}/new_pools?page=1`, { headers: { Accept: "application/json" } })
    ]);
    const trPools = (await trRes.json()).data || [];
    const nwPools = (await nwRes.json()).data || [];
    if (!trPools.length || !nwPools.length) return;

    const trLiqs = trPools.map(p => Number(p.attributes?.reserve_in_usd || 0));
    const nwLiqs = nwPools.map(p => Number(p.attributes?.reserve_in_usd || 0));
    const medTrend = median(trLiqs);
    const medNew = median(nwLiqs);
    const under10k = nwLiqs.filter(x => x < 10000).length;
    const riskPct = Math.round((under10k / nwLiqs.length) * 100);

    let nwBuys = 0, nwTx = 0;
    for (const p of nwPools) {
      const b = Number(p.attributes?.transactions?.h24?.buys || 0);
      const s = Number(p.attributes?.transactions?.h24?.sells || 0);
      nwBuys += b;
      nwTx += b + s;
    }
    const buyPct = nwTx > 0 ? Math.round((nwBuys / nwTx) * 100) : 50;
    const gap = medNew > 0 ? (medTrend / medNew).toFixed(1) : "100+";

    $("st-new-liq").textContent = fmtUsd(medNew);
    $("st-thin-pct").textContent = `${nwPools.length} fresh pools sampled`;
    $("st-trend-liq").textContent = fmtUsd(medTrend);
    $("st-liq-gap").textContent = `${gap}x deeper than new pools`;
    $("st-new-buy").textContent = `${buyPct}%`;
    $("st-risk-pct").textContent = `${riskPct}%`;
    $("st-risk-pct").style.color = riskPct >= 60 ? "var(--red)" : "var(--amber)";

    const insight = `Live CoinGecko DEX snapshot: ${riskPct}% of the latest ${nwPools.length} newly launched Solana pools have under $10K liquidity (median ${fmtUsd(medNew)}), compared to ${fmtUsd(medTrend)} median liquidity across trending pools (${gap}x deeper). Even a $500 swap into a median new pool faces severe AMM price impact unless pre-checked.`;
    $("study-insight").textContent = insight;

    state.lastStudyMarkdown = [
      `# Solana Long-Tail Liquidity Snapshot (Live via SolCheck + CoinGecko API)`,
      ``,
      `- **Timestamp:** ${new Date().toISOString()}`,
      `- **Trending Pools Median Liquidity (${trPools.length} pools):** ${fmtUsd(medTrend)}`,
      `- **Newly Launched Pools Median Liquidity (${nwPools.length} pools):** ${fmtUsd(medNew)} (${gap}x shallower)`,
      `- **Fresh Pools Under $10K Liquidity (High Slippage Risk):** ${riskPct}% (${under10k}/${nwPools.length})`,
      `- **24h Buy Share on Fresh Pools:** ${buyPct}%`,
      ``,
      `> ${insight}`,
      ``,
      `Explore live: https://solcheck-2y0.pages.dev`
    ].join("\n");
  } catch {}
}
