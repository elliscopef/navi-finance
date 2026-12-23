const app = document.querySelector("#app");
const stamp = document.querySelector("#stamp");
const scanStamp = document.querySelector("#scanStamp");
const activityStamp = document.querySelector("#activityStamp");
const reportStamp = document.querySelector("#reportStamp");
const refresh = document.querySelector("#refresh");

const state = {
  data: null,
  query: "",
  status: "all",
  market: "all",
  sort: "supplyUsd",
  dir: "desc",
  selected: null,
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usdSmall = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const num = new Intl.NumberFormat("en-US");

function money(value) {
  const amount = Number(value) || 0;
  return Math.abs(amount) >= 1000 ? usd.format(amount) : usdSmall.format(amount);
}
function compactMoney(value) {
  const amount = Number(value) || 0;
  if (Math.abs(amount) >= 1_000_000) return `$${(amount / 1_000_000).toFixed(1)}M`;
  if (Math.abs(amount) >= 1000) return `$${(amount / 1000).toFixed(0)}k`;
  return money(amount);
}
function count(value) {
  return num.format(Math.round(Number(value) || 0));
}
function pct(value) {
  return `${((Number(value) || 0) * 100).toFixed(1)}%`;
}
function rate(value) {
  return `${(Number(value) || 0).toFixed(2)}%`;
}
function pending(value, ready, fallback = "统计中") {
  return ready ? value : fallback;
}
function shareClass(value) {
  const share = Number(value) || 0;
  if (share >= 0.5) return "share-high";
  if (share >= 0.25) return "share-mid";
  return "";
}
function statusLabel(status) {
  if (status === "active" || status === "open") return "活跃";
  if (status === "deprecating") return "退出中";
  if (status === "deprecated") return "已退出";
  return status || "未知";
}
function pill(status) {
  const kind = status === "active" || status === "open" ? "" : status === "deprecated" ? "bad" : "warn";
  return `<span class="pill ${kind}">${statusLabel(status)}</span>`;
}

function bars(rows, valueKey, format) {
  const max = Math.max(...rows.map((row) => row[valueKey] || 0), 1);
  return `<div class="bars">${rows.map((row) => `
    <div class="bar-row">
      <span>${row.label || row.symbol}</span>
      <div class="track"><div class="fill ${valueKey === "suppliers" || valueKey === "dataVolume" || valueKey === "currentSuppliers" || valueKey === "users24h" ? "alt" : ""}" style="width:${((row[valueKey] || 0) / max) * 100}%"></div></div>
      <b>${format(row[valueKey])}</b>
    </div>`).join("")}</div>`;
}

function filteredPools() {
  const query = state.query.trim().toLowerCase();
  let rows = state.data.pools.filter((pool) => {
    const statusOk = state.status === "all" || pool.status === state.status;
    const marketOk = state.market === "all" || pool.market === state.market;
    const text = `${pool.symbol} ${pool.coinType} ${pool.market} ${pool.marketName}`.toLowerCase();
    return statusOk && marketOk && (!query || text.includes(query));
  });
  const dir = state.dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const left = a[state.sort] ?? -1;
    const right = b[state.sort] ?? -1;
    if (typeof left === "string") return left.localeCompare(right) * dir;
    return (left - right) * dir;
  });
  return rows;
}

function sortHeader(key, label) {
  const mark = state.sort === key ? (state.dir === "desc" ? " ↓" : " ↑") : "";
  return `<th><button type="button" data-sort="${key}">${label}${mark}</button></th>`;
}

function scanLabel(scan) {
  if (!scan) return "存款者扫描尚未开始";
  if (scan.status === "running") return `正在扫描存款者 ${scan.done}/${scan.total}`;
  if (scan.status === "ready") return `存款者扫描完成 ${scan.done}/${scan.total}`;
  if (scan.status === "partial") return `存款者扫描部分完成 ${scan.done}/${scan.total}`;
  return "存款者扫描尚未开始";
}

function reportLabel(report) {
  if (!report) return "日报尚未生成";
  if (report.status === "running") return "正在回放近 7 日事件并生成日报";
  if (report.status === "ready" && report.days?.length) {
    const next = report.nextRunAt ? new Date(report.nextRunAt).toLocaleString("zh-CN") : "";
    return `日报已更新，下次自动刷新 ${next}`;
  }
  if (report.status === "error") return `日报生成失败：${report.error || "未知错误"}`;
  return "日报尚未生成";
}

function chartScale(values) {
  const max = Math.max(...values, 1);
  return max * 1.12;
}

function lineChart(rows, valueKey, format) {
  if (!rows.length) return "<p class='section-note'>日报生成后显示走势。</p>";
  const width = 640;
  const height = 220;
  const pad = { l: 46, r: 12, t: 16, b: 32 };
  const max = chartScale(rows.map((row) => row[valueKey] || 0));
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const x = (index) => pad.l + (rows.length === 1 ? innerW / 2 : (index / (rows.length - 1)) * innerW);
  const y = (value) => pad.t + innerH - ((value || 0) / max) * innerH;
  const points = rows.map((row, index) => `${x(index)},${y(row[valueKey])}`).join(" ");
  const ticks = [0, 0.5, 1].map((part) => {
    const value = max * part;
    const yy = y(value);
    return `<line class="grid" x1="${pad.l}" y1="${yy}" x2="${width - pad.r}" y2="${yy}"></line><text x="4" y="${yy + 3}">${format(value)}</text>`;
  }).join("");
  const labels = rows.map((row, index) => {
    if (rows.length > 8 && index % 2 === 1) return "";
    const label = String(row.date || row.hour || "").slice(5);
    return `<text x="${x(index)}" y="${height - 10}" text-anchor="middle">${label}</text>`;
  }).join("");
  const dots = rows.map((row, index) => `<circle class="dot" cx="${x(index)}" cy="${y(row[valueKey])}" r="3.5"><title>${row.date || row.hour}: ${format(row[valueKey])}</title></circle>`).join("");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img">${ticks}<polyline class="line" points="${points}"></polyline>${dots}${labels}</svg>`;
}

function barChart(rows, valueKey, format) {
  if (!rows.length) return "<p class='section-note'>日报生成后显示柱状图。</p>";
  const width = 640;
  const height = 220;
  const pad = { l: 46, r: 12, t: 16, b: 32 };
  const max = chartScale(rows.map((row) => row[valueKey] || 0));
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const slot = innerW / rows.length;
  const barW = Math.max(8, slot * 0.56);
  const y = (value) => pad.t + innerH - ((value || 0) / max) * innerH;
  const ticks = [0, 0.5, 1].map((part) => {
    const value = max * part;
    const yy = y(value);
    return `<line class="grid" x1="${pad.l}" y1="${yy}" x2="${width - pad.r}" y2="${yy}"></line><text x="4" y="${yy + 3}">${format(value)}</text>`;
  }).join("");
  const bars = rows.map((row, index) => {
    const value = row[valueKey] || 0;
    const xx = pad.l + index * slot + (slot - barW) / 2;
    const yy = y(value);
    const label = String(row.date || row.hour || "").slice(5);
    return `<rect class="bar" x="${xx}" y="${yy}" width="${barW}" height="${Math.max(0, pad.t + innerH - yy)}"><title>${row.date || row.hour}: ${format(value)}</title></rect><text x="${xx + barW / 2}" y="${height - 10}" text-anchor="middle">${label}</text>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img">${ticks}${bars}</svg>`;
}

function activityLabel(activity, totals) {
  if (!activity) return "24 小时事件尚未回放";
  if (activity.status === "running") return "正在回放过去 24 小时事件";
  if (activity.status === "ready" && totals?.activityReady) {
    const end = activity.windowEnd ? new Date(activity.windowEnd).toLocaleString("zh-CN") : "";
    return `24 小时窗口截至 ${end}`;
  }
  if (activity.status === "error") return `24 小时回放失败：${activity.error || "未知错误"}`;
  return "24 小时事件尚未回放";
}

function bucketBars(buckets) {
  if (!buckets?.length) return "<p class='section-note'>这个池还没有完成存款者扫描。</p>";
  return bars(buckets.map((bucket) => ({ label: bucket.label, count: bucket.count })), "count", count);
}

function renderDetail(selected) {
  if (!selected) return "";
  const supply = selected.supplyDepositors;
  const borrow = selected.borrowDepositors;
  const scanReady = selected.depositorScan === "ready";
  const activityReady = selected.activityScan === "ready";
  const activity = selected.activity24h;
  return `
    <h3>${selected.symbol}</h3>
    <p>${pill(selected.status)} <span class="pill">${selected.marketName}</span> ${selected.isolated ? "<span class='pill warn'>隔离</span>" : ""}</p>
    <dl>
      <div><dt>登记存款地址</dt><dd>${count(selected.suppliers)}</dd></div>
      <div><dt>当前存款者</dt><dd>${scanReady ? count(selected.currentSuppliers) : "扫描中"}</dd></div>
      <div><dt>登记借款地址</dt><dd>${count(selected.borrowers)}</dd></div>
      <div><dt>当前借款者</dt><dd>${scanReady ? count(selected.currentBorrowers) : "扫描中"}</dd></div>
      <div><dt>用户表数据量</dt><dd>${count(selected.dataVolume)}</dd></div>
      <div><dt>数据量占比</dt><dd>${pct(selected.dataShare)}</dd></div>
      <div><dt>存款</dt><dd>${money(selected.supplyUsd)}</dd></div>
      <div><dt>存款占比</dt><dd>${pct(selected.supplyShare)}</dd></div>
      <div><dt>借款</dt><dd>${money(selected.borrowUsd)}</dd></div>
      <div><dt>利用率</dt><dd>${pct(selected.utilization)}</dd></div>
      <div><dt>过去 24 小时用户</dt><dd>${pending(count(selected.users24h), activityReady)}</dd></div>
      <div><dt>24 小时存款用户</dt><dd>${pending(count(selected.depositUsers24h), activityReady)}</dd></div>
      <div><dt>24 小时存款</dt><dd>${pending(money(selected.depositUsd24h), activityReady)}</dd></div>
      <div><dt>24 小时取款</dt><dd>${pending(money(selected.withdrawUsd24h), activityReady)}</dd></div>
      <div><dt>24 小时净存款</dt><dd>${pending(money(selected.netDepositUsd24h), activityReady)}</dd></div>
      <div><dt>24 小时存 / 取笔数</dt><dd>${activityReady ? `${count(activity.depositEvents)} / ${count(activity.withdrawEvents)}` : "统计中"}</dd></div>
      <div><dt>最大地址存款</dt><dd>${scanReady ? money(selected.whaleUsd) : "扫描中"}</dd></div>
      <div><dt>最大地址占比</dt><dd class="${scanReady ? shareClass(selected.whaleShare) : ""}">${scanReady ? pct(selected.whaleShare) : "扫描中"}</dd></div>
      <div><dt>最大地址</dt><dd class="mono">${scanReady ? selected.whaleAddress || "—" : "扫描中"}</dd></div>
      <div><dt>前十地址占比</dt><dd>${scanReady ? pct(selected.top10Share) : "扫描中"}</dd></div>
      <div><dt>每个登记地址对应存款</dt><dd>${money(selected.usdPerSupplier)}</dd></div>
      <div><dt>每个当前存款者对应存款</dt><dd>${scanReady ? money(selected.usdPerCurrentSupplier) : "扫描中"}</dd></div>
      <div><dt>存款者中位数</dt><dd>${scanReady ? money(supply.medianUsd) : "扫描中"}</dd></div>
      <div><dt>存款者 HHI</dt><dd>${scanReady ? supply.hhi.toFixed(3) : "扫描中"}</dd></div>
      <div><dt>LTV / 清算线</dt><dd>${pct(selected.ltv)} / ${pct(selected.liquidationThreshold)}</dd></div>
      <div><dt>供给构成</dt><dd>底仓 ${rate(selected.supplyParts.vault)} · 奖励 ${rate(selected.supplyParts.boosted)}</dd></div>
    </dl>
    ${scanReady ? `
      <h4>当前存款者分布</h4>
      ${bucketBars(supply.buckets)}
      <h4>最大存款地址</h4>
      <div class="table-wrap compact">
        <table>
          <thead><tr><th class="left">地址</th><th>数量</th><th>美元</th><th>占比</th></tr></thead>
          <tbody>
            ${supply.top.map((row) => `<tr><td class="left mono">${row.short}</td><td>${count(row.tokens)}</td><td>${money(row.usd)}</td><td class="${shareClass(row.share)}">${pct(row.share)}</td></tr>`).join("")}
          </tbody>
        </table>
      </div>
      <p class="section-note">当前借款者 ${count(borrow.current)}，前十借款地址占 ${pct(borrow.top10Share)}。</p>
    ` : `<p class="section-note">这个池的余额表还在扫描。登记地址已经可读，当前存款者和大户占比要等扫描完成。</p>`}
    ${selected.reserveId ? `<p><a href="https://suiscan.xyz/mainnet/object/${selected.reserveId}" target="_blank" rel="noreferrer">在 Suiscan 打开储备对象</a></p>` : ""}
  `;
}

function render() {
  const data = state.data;
  const totals = data.totals;
  const rows = filteredPools();
  const selected = data.pools.find((pool) => pool.uniqueId === state.selected) || rows[0] || data.pools[0];
  state.selected = selected?.uniqueId ?? null;
  const capitalBars = [...data.pools].sort((a, b) => b.supplyUsd - a.supplyUsd).slice(0, 8);
  const userBars = [...data.pools].sort((a, b) => b.suppliers - a.suppliers).slice(0, 8);
  const dataBars = [...data.pools].sort((a, b) => b.dataVolume - a.dataVolume).slice(0, 8);
  const currentBars = [...data.pools].filter((pool) => pool.depositorScan === "ready").sort((a, b) => (b.currentSuppliers || 0) - (a.currentSuppliers || 0)).slice(0, 8);
  const activityBars = [...data.pools].filter((pool) => pool.activityScan === "ready").sort((a, b) => (b.users24h || 0) - (a.users24h || 0)).slice(0, 8);
  const whaleShareBars = [...data.pools].filter((pool) => pool.depositorScan === "ready").sort((a, b) => (b.whaleShare || 0) - (a.whaleShare || 0)).slice(0, 8);
  const whaleUsdRows = [...data.pools].filter((pool) => pool.depositorScan === "ready").sort((a, b) => (b.whaleUsd || 0) - (a.whaleUsd || 0)).slice(0, 12);
  const familyBars = data.families.map((family) => ({ label: family.label, supplyUsd: family.supplyUsd }));
  const marketBars = data.markets.map((market) => ({ label: market.name, supplyUsd: market.supplyUsd }));
  const topWhale = whaleUsdRows[0];
  const concentrated = whaleShareBars[0];

  stamp.textContent = `更新于 ${new Date(data.fetchedAt).toLocaleString("zh-CN")}`;
  scanStamp.textContent = scanLabel(data.scan);
  activityStamp.textContent = activityLabel(data.activity, totals);
  reportStamp.textContent = reportLabel(data.report);
  const reportDays = data.report?.days || [];
  const reportHours = data.report?.hours || [];
  const latestDay = reportDays[reportDays.length - 1];
  const avgDau = reportDays.length ? reportDays.reduce((sum, day) => sum + (day.dau || 0), 0) / reportDays.length : 0;
  app.innerHTML = `
    <section id="overview">
      <h2>总览</h2>
      <p class="section-note">池子存款和借款用开放 API 已含指数的数量再乘价格。登记用户是每个池链上余额表的地址条数。当前存款者只统计余额大于 0 的地址。过去 24 小时用户按主网存取借还事件去重。跨池相加会把同一个人算多次。</p>
      <div class="kpis">
        <div class="card"><span>存款价值</span><strong>${money(totals.supplyUsd)}</strong><em>开放 API TVL ${money(totals.apiTvl)}</em></div>
        <div class="card"><span>借款价值</span><strong>${money(totals.borrowUsd)}</strong><em>利用率 ${pct(totals.utilization)}</em></div>
        <div class="card"><span>登记存款地址</span><strong>${count(totals.suppliers)}</strong><em>${totals.markets} 个市场 · ${totals.pools} 个池</em></div>
        <div class="card"><span>用户表数据量</span><strong>${count(totals.dataVolume)}</strong><em>存款表 ${count(totals.suppliers)} · 借款表 ${count(totals.borrowers)}</em></div>
        <div class="card"><span>当前存款者</span><strong>${totals.scannedPools ? count(totals.currentSuppliers) : "扫描中"}</strong><em>已扫描 ${count(totals.scannedPools)} / ${count(totals.pools)} 池</em></div>
        <div class="card"><span>当前借款者</span><strong>${totals.scannedPools ? count(totals.currentBorrowers) : "扫描中"}</strong><em>API 用户 ${count(totals.apiUsers)} / 交互 ${count(totals.apiActiveUsers)}</em></div>
        <div class="card"><span>过去 24 小时用户</span><strong>${pending(count(totals.users24h), totals.activityReady)}</strong><em>存款地址 ${pending(count(totals.depositUsers24h), totals.activityReady)} · 取款地址 ${pending(count(totals.withdrawUsers24h), totals.activityReady)}</em></div>
        <div class="card"><span>过去 24 小时净存款</span><strong>${pending(money(totals.netDepositUsd24h), totals.activityReady)}</strong><em>存入 ${pending(money(totals.depositUsd24h), totals.activityReady)} · 取出 ${pending(money(totals.withdrawUsd24h), totals.activityReady)}</em></div>
      </div>
      <ul class="narrative">${data.narrative.map((line) => `<li>${line}</li>`).join("")}</ul>
    </section>

    <section id="report">
      <h2>日报</h2>
      <p class="section-note">后台每 24 小时重拉一次协议、池子和链上事件，并记下当天快照。日活按 UTC 自然日统计，地址在当天做过存、取、借或还就算活跃。近 7 个完整 UTC 日由主网事件回放得到，金额按当前价格估算。当天数字会随新事件继续增加。</p>
      <div class="kpis">
        <div class="card"><span>今日日活</span><strong>${latestDay ? count(latestDay.dau) : "生成中"}</strong><em>${latestDay ? latestDay.date : "等待事件回放"} · UTC</em></div>
        <div class="card"><span>近 ${reportDays.length || 7} 日平均日活</span><strong>${reportDays.length ? count(avgDau) : "生成中"}</strong><em>按已回放自然日平均</em></div>
        <div class="card"><span>今日存款用户</span><strong>${latestDay ? count(latestDay.depositUsers) : "生成中"}</strong><em>今日存入 ${latestDay ? money(latestDay.depositUsd) : "生成中"}</em></div>
        <div class="card"><span>今日净存款</span><strong>${latestDay ? money(latestDay.netDepositUsd) : "生成中"}</strong><em>取出 ${latestDay ? money(latestDay.withdrawUsd) : "生成中"}</em></div>
      </div>
      <div class="chart-grid">
        <div class="chart-card">
          <h3>每日日活用户</h3>
          <p>纵轴是当天去重活跃地址数，横轴是 UTC 日期。</p>
          ${lineChart(reportDays, "dau", count)}
        </div>
        <div class="chart-card">
          <h3>每日存款金额</h3>
          <p>纵轴是当天 DepositEvent 金额，单位美元。</p>
          ${barChart(reportDays, "depositUsd", compactMoney)}
        </div>
        <div class="chart-card">
          <h3>过去 24 小时分时活跃</h3>
          <p>纵轴是该小时去重活跃地址数，横轴是 UTC 小时。</p>
          ${lineChart(reportHours, "users", count)}
        </div>
        <div class="chart-card">
          <h3>每日取款金额</h3>
          <p>纵轴是当天 WithdrawEvent 金额，单位美元。</p>
          ${barChart(reportDays, "withdrawUsd", compactMoney)}
        </div>
      </div>
      <div class="table-wrap compact">
        <table>
          <thead><tr><th class="left">日期 UTC</th><th>日活</th><th>存款用户</th><th>取款用户</th><th>存款笔数</th><th>取款笔数</th><th>存款</th><th>取款</th><th>净存款</th></tr></thead>
          <tbody>
            ${reportDays.length ? [...reportDays].reverse().map((day) => `<tr>
              <td class="left">${day.date}</td>
              <td>${count(day.dau)}</td>
              <td>${count(day.depositUsers)}</td>
              <td>${count(day.withdrawUsers)}</td>
              <td>${count(day.depositEvents)}</td>
              <td>${count(day.withdrawEvents)}</td>
              <td>${money(day.depositUsd)}</td>
              <td>${money(day.withdrawUsd)}</td>
              <td>${money(day.netDepositUsd)}</td>
            </tr>`).join("") : `<tr><td class="left" colspan="9">正在回放近 7 日事件，完成后显示日报表。</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>

    <section id="activity">
      <h2>过去 24 小时</h2>
      <p class="section-note">按当前借贷包的 Deposit、Withdraw、Borrow、Repay 事件回放。一个地址在同一池里做了多种操作只计一次。金额按该代币自己的小数位还原后再乘现价。</p>
      <div class="kpis">
        <div class="card"><span>活跃地址</span><strong>${pending(count(totals.users24h), totals.activityReady)}</strong><em>跨池去重后的协议级人数</em></div>
        <div class="card"><span>存款事件</span><strong>${pending(count(totals.depositEvents24h), totals.activityReady)}</strong><em>${pending(count(totals.depositUsers24h), totals.activityReady)} 个地址</em></div>
        <div class="card"><span>取款事件</span><strong>${pending(count(totals.withdrawEvents24h), totals.activityReady)}</strong><em>${pending(count(totals.withdrawUsers24h), totals.activityReady)} 个地址</em></div>
        <div class="card"><span>净流入</span><strong>${pending(money(totals.netDepositUsd24h), totals.activityReady)}</strong><em>存入减取出，未扣借款变动</em></div>
      </div>
      <h3 style="margin-top:22px">24 小时用户最多的八个池</h3>
      ${activityBars.length ? bars(activityBars.map((pool) => ({ label: `${pool.symbol} · ${pool.market}`, users24h: pool.users24h })), "users24h", count) : "<p class='section-note'>事件回放完成后显示分池活跃用户。</p>"}
    </section>

    <section id="whales">
      <h2>大户</h2>
      <p class="section-note">最大地址按当前余额大于 0 的存款排序。占比是该地址美元存款除以这个池已扫描到的当前存款。扫描未完成的池先不进排名。</p>
      <div class="kpis">
        <div class="card"><span>体量最大的地址</span><strong>${topWhale ? money(topWhale.whaleUsd) : "扫描中"}</strong><em>${topWhale ? `${topWhale.marketName} · ${topWhale.symbol} · ${topWhale.whaleAddress}` : "等待存款者扫描"}</em></div>
        <div class="card"><span>该地址占池比例</span><strong class="${topWhale ? shareClass(topWhale.whaleShare) : ""}">${topWhale ? pct(topWhale.whaleShare) : "扫描中"}</strong><em>${topWhale ? `池子存款 ${money(topWhale.supplyUsd)}` : ""}</em></div>
        <div class="card"><span>最集中的池</span><strong class="${concentrated ? shareClass(concentrated.whaleShare) : ""}">${concentrated ? pct(concentrated.whaleShare) : "扫描中"}</strong><em>${concentrated ? `${concentrated.marketName} · ${concentrated.symbol} · ${money(concentrated.whaleUsd)}` : ""}</em></div>
        <div class="card"><span>已扫描池</span><strong>${count(totals.scannedPools)} / ${count(totals.pools)}</strong><em>大户数字只覆盖当前余额表</em></div>
      </div>
      <div class="whale-grid" style="margin-top:18px">
        <div>
          <h3>最大地址体量</h3>
          <div class="table-wrap compact">
            <table>
              <thead><tr><th class="left">池子</th><th>市场</th><th>最大地址</th><th>存款</th><th>占池</th><th>当前存款者</th></tr></thead>
              <tbody>
                ${whaleUsdRows.map((pool) => `<tr class="clickable ${pool.uniqueId === selected.uniqueId ? "active" : ""}" data-id="${escapeAttr(pool.uniqueId)}">
                  <td class="left">${pool.symbol}</td>
                  <td>${pool.marketName}</td>
                  <td class="mono">${pool.whaleAddress || "—"}</td>
                  <td>${money(pool.whaleUsd)}</td>
                  <td class="${shareClass(pool.whaleShare)}">${pct(pool.whaleShare)}</td>
                  <td>${count(pool.currentSuppliers)}</td>
                </tr>`).join("") || `<tr><td class="left" colspan="6">扫描完成后显示大户排名。</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>
        <div>
          <h3>最大地址占比</h3>
          ${whaleShareBars.length ? bars(whaleShareBars.map((pool) => ({ label: `${pool.symbol} · ${pool.market}`, whaleShare: pool.whaleShare })), "whaleShare", pct) : "<p class='section-note'>扫描完成后显示集中度排名。</p>"}
        </div>
      </div>
    </section>

    <section id="markets">
      <h2>市场</h2>
      <p class="section-note">每个市场有独立的 Storage。独立用户来自该市场 user_info 表，不等于各池登记地址之和。</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th class="left">市场</th>
              <th>池子</th>
              <th>独立用户</th>
              <th>登记存款地址</th>
              <th>登记借款地址</th>
              <th>数据量</th>
              <th>存款</th>
              <th>借款</th>
              <th>存款占比</th>
            </tr>
          </thead>
          <tbody>
            ${data.markets.map((market) => `<tr>
              <td class="left">${market.name}</td>
              <td>${count(market.pools)}</td>
              <td>${count(market.uniqueUsers)}</td>
              <td>${count(market.suppliers)}</td>
              <td>${count(market.borrowers)}</td>
              <td>${count(market.dataVolume)}</td>
              <td>${money(market.supplyUsd)}</td>
              <td>${money(market.borrowUsd)}</td>
              <td>${pct(market.supplyShare)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </section>

    <section id="allocation">
      <h2>资产分配</h2>
      <p class="section-note">存款集中度 HHI ${totals.hhi.toFixed(3)}，前五池占存款 ${pct(totals.top5Share)}。HHI 越接近 1，钱越集中在单一池。</p>
      <div class="split">
        <div>
          <h3>按市场</h3>
          ${bars(marketBars, "supplyUsd", money)}
        </div>
        <div>
          <h3>按资产族</h3>
          ${bars(familyBars, "supplyUsd", money)}
        </div>
      </div>
      <div class="family-grid" style="margin-top:14px">
        ${data.families.map((family) => `<div class="card"><span>${family.label}</span><strong>${pct(family.supplyShare)}</strong><em>${count(family.suppliers)} 登记存款 · ${count(family.dataVolume)} 条用户记录</em></div>`).join("")}
      </div>
      <h3 style="margin-top:22px">存款最大的八个池</h3>
      ${bars(capitalBars, "supplyUsd", money)}
    </section>

    <section id="depositors">
      <h2>存款者</h2>
      <p class="section-note">左图是登记过的存款地址，中图是用户表数据量，右图是已扫描池的当前存款者。地址多不代表钱多。点下面的池子看持仓分布和最大地址。</p>
      <div class="triple">
        <div>
          <h3>登记存款地址</h3>
          ${bars(userBars, "suppliers", count)}
        </div>
        <div>
          <h3>用户表数据量</h3>
          ${bars(dataBars, "dataVolume", count)}
        </div>
        <div>
          <h3>当前存款者</h3>
          ${currentBars.length ? bars(currentBars.map((pool) => ({ label: `${pool.symbol} · ${pool.market}`, currentSuppliers: pool.currentSuppliers })), "currentSuppliers", count) : "<p class='section-note'>扫描完成后显示当前存款者排名。</p>"}
        </div>
      </div>
      <div class="detail" id="detail">${renderDetail(selected)}</div>
    </section>

    <section id="pools">
      <h2>每一个池</h2>
      <p class="section-note">点一行看这个池的用户量、存款量、24 小时活跃地址和大户占比。供给年化来自激励接口，已经包含奖励。</p>
      <div class="toolbar">
        <input id="q" placeholder="搜索符号、市场或合约类型" value="${escapeAttr(state.query)}" />
        <select id="market">
          <option value="all" ${state.market === "all" ? "selected" : ""}>全部市场</option>
          ${data.markets.map((market) => `<option value="${escapeAttr(market.key)}" ${state.market === market.key ? "selected" : ""}>${market.name}</option>`).join("")}
        </select>
        <select id="status">
          <option value="all" ${state.status === "all" ? "selected" : ""}>全部状态</option>
          <option value="active" ${state.status === "active" ? "selected" : ""}>活跃</option>
          <option value="deprecating" ${state.status === "deprecating" ? "selected" : ""}>退出中</option>
          <option value="deprecated" ${state.status === "deprecated" ? "selected" : ""}>已退出</option>
        </select>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              ${sortHeader("symbol", "资产")}
              <th>市场</th>
              <th>状态</th>
              ${sortHeader("suppliers", "登记用户")}
              ${sortHeader("currentSuppliers", "当前存款者")}
              ${sortHeader("users24h", "24小时用户")}
              ${sortHeader("supplyUsd", "存款")}
              ${sortHeader("depositUsd24h", "24小时存款")}
              ${sortHeader("borrowUsd", "借款")}
              ${sortHeader("whaleUsd", "最大地址存款")}
              ${sortHeader("whaleShare", "大户占比")}
              ${sortHeader("top10Share", "前十占比")}
              ${sortHeader("utilization", "利用率")}
              ${sortHeader("supplyApy", "供给年化")}
            </tr>
          </thead>
          <tbody>
            ${rows.map((pool) => `<tr class="clickable ${pool.uniqueId === selected.uniqueId ? "active" : ""}" data-id="${escapeAttr(pool.uniqueId)}">
              <td class="left"><div class="asset">${pool.logo ? `<img alt="" src="${escapeAttr(pool.logo)}" />` : ""}<span>${pool.symbol}</span></div></td>
              <td>${pool.marketName}</td>
              <td>${pill(pool.status)}</td>
              <td>${count(pool.suppliers)}</td>
              <td>${pool.depositorScan === "ready" ? count(pool.currentSuppliers) : "…"}</td>
              <td>${pool.activityScan === "ready" ? count(pool.users24h) : "…"}</td>
              <td>${money(pool.supplyUsd)}</td>
              <td>${pool.activityScan === "ready" ? money(pool.depositUsd24h) : "…"}</td>
              <td>${money(pool.borrowUsd)}</td>
              <td>${pool.depositorScan === "ready" ? money(pool.whaleUsd) : "…"}</td>
              <td class="${pool.depositorScan === "ready" ? shareClass(pool.whaleShare) : ""}">${pool.depositorScan === "ready" ? pct(pool.whaleShare) : "…"}</td>
              <td>${pool.depositorScan === "ready" ? pct(pool.top10Share) : "…"}</td>
              <td>${pct(pool.utilization)}</td>
              <td>${rate(pool.supplyApy)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </section>

    <section id="vaults">
      <h2>Volo 金库</h2>
      <p class="section-note">NAVI MCP 给出每个金库的锁仓和收益，没有给出每个金库的用户数。平台锁仓 ${money(totals.voloTvl)}，累计收入 ${money(totals.voloRevenue)}。</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th class="left">金库</th><th>状态</th><th>风险</th><th>锁仓</th><th>即时 APR</th><th>7 日 APY</th><th>30 日 APY</th><th>容量使用</th></tr></thead>
          <tbody>
            ${data.vaults.map((vault) => `<tr>
              <td class="left">${vault.name}</td>
              <td>${pill(vault.status === "open" ? "active" : vault.status)}</td>
              <td>${vault.risk || "—"}</td>
              <td>${money(vault.stakedUsd)}</td>
              <td>${rate(vault.apr)}</td>
              <td>${rate(vault.apy7d)}</td>
              <td>${rate(vault.apy30d)}</td>
              <td>${vault.cap > 0 ? pct(vault.staked / vault.cap) : "—"}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </section>

    <section id="method" class="method">
      <h2>口径</h2>
      <p>池子余额、价格、LTV 和年化来自 <code>${data.sources.pools}</code>。协议级用户数、主市场池子对照和 Volo 来自 <code>${data.sources.mcp}</code> 的 <code>navi_get_protocol_stats</code>、<code>navi_get_pools</code>、<code>volo_get_vaults</code>、<code>volo_get_vault_system_summary</code>。</p>
      <p>每个池的登记地址和用户表数据量来自 ${data.sources.chain} 的 <code>user_state.size</code>。当前存款者通过翻页读取同一张表，只统计余额大于 0 的地址。用户余额按 9 位小数还原，再乘供给或借款指数和代币价格。池子总量直接使用开放 API 的 <code>totalSupplyAmount</code> 与 <code>borrowedAmount</code>。最大地址存款和占池比例来自这张当前余额表。</p>
      <p>过去 24 小时用户来自 ${data.sources.events} 的 DepositEvent、WithdrawEvent、BorrowEvent、RepayEvent。按 <code>market_id</code> 和 <code>reserve</code> 归到各个池，同一地址在同一池只计一次。事件金额按该代币自己的小数位还原，和池子总量使用的 9 位内部精度不是同一套单位。</p>
      <p>日报每 24 小时自动重跑一次。日活按 UTC 自然日去重，近 7 日和过去 24 小时分时曲线都来自同一批主网事件。历史金额用当前价格估算，不是当时成交价。</p>
      <p>各池地址相加不等于独立用户。开放 API 的 <code>userAmount</code> 与链上分池表数量级不同，两边同时展示，不互相换算。MCP 主市场池子对照返回 ${count(totals.mcpPoolCount)} 条。</p>
    </section>
  `;
  bind();
}

function bind() {
  document.querySelector("#q").addEventListener("input", (event) => {
    state.query = event.target.value;
    render();
    const input = document.querySelector("#q");
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  document.querySelector("#status").addEventListener("change", (event) => {
    state.status = event.target.value;
    render();
  });
  document.querySelector("#market").addEventListener("change", (event) => {
    state.market = event.target.value;
    render();
  });
  document.querySelectorAll("[data-sort]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.dataset.sort;
      if (state.sort === key) state.dir = state.dir === "desc" ? "asc" : "desc";
      else {
        state.sort = key;
        state.dir = key === "symbol" ? "asc" : "desc";
      }
      render();
    });
  });
  document.querySelectorAll("tr[data-id]").forEach((row) => {
    row.addEventListener("click", () => {
      state.selected = row.dataset.id;
      render();
      document.querySelector("#detail")?.scrollIntoView({ block: "nearest" });
    });
  });
}

function escapeAttr(value) {
  return String(value).replace(/[&"<>]/g, (char) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" }[char]));
}

let warming = false;

function deskBusy(data = state.data) {
  if (!data) return true;
  const scanBusy = data.scan?.status === "running" || data.totals?.scannedPools < data.totals?.pools;
  const activityBusy = !data.totals?.activityReady || data.activity?.status === "running";
  const reportBusy = data.report?.status === "running" || !(data.report?.days || []).length;
  return Boolean(scanBusy || activityBusy || reportBusy);
}

async function warm() {
  if (warming) return;
  warming = true;
  try {
    await fetch("/api/warm", { cache: "no-store" });
    if (deskBusy()) await load();
  } catch {
    // Snapshot polling still refreshes the desk if warmup is interrupted.
  } finally {
    warming = false;
  }
}

async function load() {
  refresh.disabled = true;
  try {
    const response = await fetch("/api/snapshot", { cache: "no-store" });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    state.data = body;
    if (state.selected == null && body.pools[0]) state.selected = body.pools[0].uniqueId;
    render();
    if (deskBusy(body)) warm();
  } catch (error) {
    stamp.textContent = "读取失败";
    app.innerHTML = `<p class="error">没有拿到 NAVI 数据：${escapeAttr(error.message)}</p>`;
  } finally {
    refresh.disabled = false;
  }
}

refresh.addEventListener("click", load);
load();
setInterval(() => {
  if (deskBusy()) load();
}, 8000);
