/* ============================================================
   Sheila (Whitehaven Sunday League) — App Logic
   Stack: Vanilla JS + Supabase
   ============================================================ */

// ===== SUPABASE INIT =====
let db;
try {
  db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
} catch (e) {
  console.warn('Supabase not configured — running in local mode');
  db = null;
}

// ===== CONSTANTS =====
const TEAMS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const TEAM_COLORS = {
  A: '#2d5a40', B: '#4a3a70', C: '#704a30',
  D: '#30607a', E: '#6a4a20', F: '#3a6a50', G: '#6a3a50'
};

// ===== APP STATE =====
const state = {
  isCommish: false,
  players: [],            // loaded from DB (or seed)
  currentRoundId: localStorage.getItem('whg_round_id') || null,
  currentRound: null,     // full round object
  roundPlayers: [],       // round_players joined with players
  historyRounds: [],      // cache for history page
  // Local UI state (pending saves)
  checkedIn: new Set(),   // player IDs checked in
  teamAssignments: {},    // playerId -> team letter
  scores: {},             // rpId -> score int
  teamScores: JSON.parse(localStorage.getItem('whg_team_scores') || '{}'), // team -> manual score
  holeWinners: {},        // hole# (1-9) -> rpId
  cthWinners: { hole2: null, hole5: null }, // rpId per CTH hole
  tiebreakerScores: {},   // team -> hole# -> score
  holeScores: {},         // rpId -> [9 hole scores] when a scorecard was uploaded
  paidIn: new Set(),
  paidOut: new Set(),
  pairGroups: [],  // [[playerId, playerId, ...], ...] — honored by balance/shuffle
  teamNarratives: {}, // team letter -> two-line bookmaker's card, rebuilt from current membership
  teamStoryMeta: { method: null, pairs: [], overflowTeams: [], adjustedTeams: [] }, // how the stories were seeded
  activityData: null, // { totalTrackedRounds, playerActivity: Map<playerId, offset> }
  season: null,       // cached promise → { year, start, end }: the season the standings show
  seasonStats: null,  // { totalRounds, lastRoundScores, byPlayer: Map<playerId, { avg, rounds, best, offset }> }
  seasonLedger: null, // cached promise → { year, roundIds, roundMeta, byPlayer } (The Bank + Trophy Case)
};

let statsInactiveExpanded = false;
let teamsInactiveExpanded = false;

// ===== AUTO-SAVE HELPERS =====
const _debounceTimers = {};
function debounce(key, fn, ms = 800) {
  clearTimeout(_debounceTimers[key]);
  _debounceTimers[key] = setTimeout(fn, ms);
}

function showSavingStatus() {
  document.querySelectorAll('.autosave-status').forEach(el => {
    el.textContent = 'Saving…';
    el.style.display = '';
  });
}

function showSavedStatus() {
  const els = document.querySelectorAll('.autosave-status');
  els.forEach(el => { el.textContent = 'Saved ✓'; });
  clearTimeout(_debounceTimers['savedHide']);
  _debounceTimers['savedHide'] = setTimeout(() => {
    els.forEach(el => { el.style.display = 'none'; });
  }, 2000);
}

function roundStatePayload() {
  return {
    holeWinners: state.holeWinners,
    cthWinners: state.cthWinners,
    tiebreakerScores: state.tiebreakerScores,
    teamNarratives: state.teamNarratives,
    teamStoryMeta: state.teamStoryMeta,
    holeScores: state.holeScores,
  };
}

function saveRoundState() {
  if (!db || !state.currentRound) return;
  const roundState = roundStatePayload();
  showSavingStatus();
  debounce('roundState', async () => {
    await db.from('rounds').update({ round_state: roundState }).eq('id', state.currentRound.id);
    showSavedStatus();
  });
}

// ===== SETUP-PHASE PERSISTENCE =====
// Auto-saves check-ins and team-letter assignments to round_players during
// status='setup' so other commish devices see the same draft on refresh.
async function persistCheckIn(playerId) {
  if (!db || !state.currentRound) return;
  showSavingStatus();
  const { error } = await db.from('round_players').upsert({
    round_id: state.currentRound.id,
    player_id: playerId,
    team: state.teamAssignments[playerId] || null,
  }, { onConflict: 'round_id,player_id' });
  if (error) { console.error('persistCheckIn:', error); return; }
  showSavedStatus();
}

async function persistCheckOut(playerId) {
  if (!db || !state.currentRound) return;
  showSavingStatus();
  const { error } = await db.from('round_players')
    .delete()
    .eq('round_id', state.currentRound.id)
    .eq('player_id', playerId);
  if (error) { console.error('persistCheckOut:', error); return; }
  showSavedStatus();
}

function persistTeamAssignment(playerId) {
  if (!db || !state.currentRound) return;
  showSavingStatus();
  debounce('team:' + playerId, async () => {
    const { error } = await db.from('round_players').upsert({
      round_id: state.currentRound.id,
      player_id: playerId,
      team: state.teamAssignments[playerId] || null,
    }, { onConflict: 'round_id,player_id' });
    if (error) { console.error('persistTeamAssignment:', error); return; }
    showSavedStatus();
  }, 400);
}

async function persistTeamAssignmentsBulk() {
  if (!db || !state.currentRound) return;
  const records = [...state.checkedIn].map(pid => ({
    round_id: state.currentRound.id,
    player_id: pid,
    team: state.teamAssignments[pid] || null,
  }));
  if (!records.length) return;
  showSavingStatus();
  const { error } = await db.from('round_players')
    .upsert(records, { onConflict: 'round_id,player_id' });
  if (error) { console.error('persistTeamAssignmentsBulk:', error); return; }
  showSavedStatus();
}

// ===== SEED DATA (fallback when Supabase not configured) =====
const SEED_PLAYERS = [
  {id:'local-0',  name:'Burton',         avg_score:34.0,  rounds_played:1},
  {id:'local-1',  name:'Jon Murdock',    avg_score:34.2,  rounds_played:10},
  {id:'local-2',  name:'Randy K.',       avg_score:35.1,  rounds_played:24},
  {id:'local-3',  name:'Corey',          avg_score:35.5,  rounds_played:4},
  {id:'local-4',  name:'Terry W.',       avg_score:36.5,  rounds_played:8},
  {id:'local-5',  name:'Terrence (T$)',  avg_score:36.8,  rounds_played:37},
  {id:'local-6',  name:'Larry',          avg_score:37.5,  rounds_played:13},
  {id:'local-7',  name:'William W.',     avg_score:37.7,  rounds_played:11},
  {id:'local-8',  name:'Jay Sheffield',  avg_score:37.75, rounds_played:8},
  {id:'local-9',  name:'Justin G',       avg_score:37.89, rounds_played:9},
  {id:'local-10', name:'Dick',           avg_score:38.1,  rounds_played:31},
  {id:'local-11', name:'Nathan',         avg_score:38.1,  rounds_played:49},
  {id:'local-12', name:'Andy',           avg_score:38.25, rounds_played:8},
  {id:'local-13', name:'Ben M.',         avg_score:38.33, rounds_played:3},
  {id:'local-14', name:'Robin',          avg_score:38.4,  rounds_played:40},
  {id:'local-15', name:'Justin D',       avg_score:38.43, rounds_played:7},
  {id:'local-16', name:'Billie W.',      avg_score:38.5,  rounds_played:13},
  {id:'local-17', name:'Lee',            avg_score:38.8,  rounds_played:36},
  {id:'local-18', name:'Rich P',         avg_score:38.9,  rounds_played:29},
  {id:'local-19', name:'Stuart',         avg_score:38.9,  rounds_played:14},
  {id:'local-20', name:'Matt W',         avg_score:39.0,  rounds_played:5},
  {id:'local-21', name:'Zac',            avg_score:39.2,  rounds_played:41},
  {id:'local-22', name:'Chris Lareau',   avg_score:39.33, rounds_played:3},
  {id:'local-23', name:'Spencer T',      avg_score:39.33, rounds_played:3},
  {id:'local-24', name:'Trey',           avg_score:39.33, rounds_played:3},
  {id:'local-25', name:'Arthur',         avg_score:39.4,  rounds_played:32},
  {id:'local-26', name:'Benton',         avg_score:39.5,  rounds_played:52},
  {id:'local-27', name:'Bill S.',        avg_score:39.6,  rounds_played:46},
  {id:'local-28', name:'Harry O',        avg_score:39.8,  rounds_played:28},
  {id:'local-29', name:'Joe Jones',      avg_score:40.1,  rounds_played:39},
  {id:'local-30', name:'Webb Playford',  avg_score:40.33, rounds_played:9},
  {id:'local-31', name:'David T.',       avg_score:40.6,  rounds_played:5},
  {id:'local-32', name:'Will Goodwin',   avg_score:40.7,  rounds_played:47},
  {id:'local-33', name:'Cary',           avg_score:40.8,  rounds_played:25},
  {id:'local-34', name:'Ricky',          avg_score:40.86, rounds_played:7},
  {id:'local-35', name:'Ben H.',         avg_score:41.0,  rounds_played:1},
  {id:'local-36', name:'Robby',          avg_score:41.1,  rounds_played:42},
  {id:'local-37', name:'John G.',        avg_score:41.33, rounds_played:3},
  {id:'local-38', name:'Brent P',        avg_score:41.5,  rounds_played:2},
  {id:'local-39', name:'JC Youngblood',  avg_score:41.5,  rounds_played:2},
  {id:'local-40', name:'Bryan H.',       avg_score:41.6,  rounds_played:43},
  {id:'local-41', name:'Joe Boone',      avg_score:41.6,  rounds_played:5},
  {id:'local-42', name:'Iain',           avg_score:41.9,  rounds_played:25},
  {id:'local-43', name:'Latty',          avg_score:42.0,  rounds_played:5},
  {id:'local-44', name:'John Markham',   avg_score:42.1,  rounds_played:46},
  {id:'local-45', name:'Hugh',           avg_score:42.3,  rounds_played:14},
  {id:'local-46', name:'Chip',           avg_score:43.2,  rounds_played:12},
  {id:'local-47', name:'Whitten S.',     avg_score:43.33, rounds_played:3},
  {id:'local-48', name:'Colin',          avg_score:44.0,  rounds_played:1},
  {id:'local-49', name:'Sam G.',         avg_score:44.0,  rounds_played:7},
];

// ===== DEEP LINK =====
let _pendingRoundOpen = null;

// ===== INIT =====
document.addEventListener('DOMContentLoaded', async () => {
  initAuth();
  await loadPlayers();
  if (db) {
    // DB is the source of truth for the active round, not localStorage.
    // Prefer in_progress (mid-game) over setup (draft); newest by created_at.
    let { data: ipRound } = await db.from('rounds')
      .select('id').eq('status', 'in_progress')
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    let activeId = ipRound?.id || null;
    if (!activeId) {
      const { data: setupRound } = await db.from('rounds')
        .select('id').eq('status', 'setup')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      activeId = setupRound?.id || null;
    }
    if (activeId) {
      state.currentRoundId = activeId;
      localStorage.setItem('whg_round_id', activeId);
    } else {
      state.currentRoundId = null;
      localStorage.removeItem('whg_round_id');
    }
  }
  if (state.currentRoundId) await loadCurrentRound();
  renderNav();

  // Resolve target page from URL:
  //  - /?p=<slug>       → redirected here by 404.html (direct navigation to /round, /guide, etc.)
  //  - /round, /guide   → pathname slug (when replaceState put it there and user refreshes)
  //  - /?round=<uuid>   → legacy deep link; also emitted by 404.html for /history?round=<uuid>
  const params    = new URLSearchParams(window.location.search);
  const deepRound = params.get('round');
  const pSlug     = params.get('p') || window.location.pathname.replace(/^\//, '').split('/')[0];
  const pageFromSlug = SLUG_PAGES[pSlug];

  if (deepRound) {
    _pendingRoundOpen = deepRound;
    showPage('history');
    return;
  }

  if (pageFromSlug) {
    showPage(pageFromSlug);
    return;
  }

  // Default page
  if (state.isCommish && state.currentRound && state.currentRound.status !== 'complete') {
    showPage(state.currentRound.status === 'in_progress' ? 'scores' : 'round');
  } else {
    showPage('stats');
  }
  // Attach round form listeners
  ['round-buyin', 'round-cth'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', updateCalc);
  });
});

// ===== AUTH =====
function initAuth() {
  state.isCommish = sessionStorage.getItem('whg_commish') === 'true';
  if (state.isCommish) document.body.classList.add('is-commish');
}

function showCommishLogin() {
  const modal = document.getElementById('commish-modal');
  modal.classList.add('open');
  document.getElementById('commish-error').textContent = '';
  document.getElementById('commish-pw').value = '';
  setTimeout(() => document.getElementById('commish-pw').focus(), 150);
}

function closeCommishModal() {
  document.getElementById('commish-modal').classList.remove('open');
}

function submitCommishPassword() {
  const entered = document.getElementById('commish-pw').value;
  let correctPw;
  try { correctPw = COMMISH_PASSWORD; } catch(e) { correctPw = null; }

  if (!correctPw) {
    // No config — warn but let through (dev mode)
    document.getElementById('commish-error').textContent = 'config.js not loaded — running in dev mode';
    grantCommishAccess();
    return;
  }
  if (entered === correctPw) {
    closeCommishModal();
    grantCommishAccess();
  } else {
    document.getElementById('commish-error').textContent = 'Incorrect password';
    document.getElementById('commish-pw').value = '';
    document.getElementById('commish-pw').focus();
  }
}

function grantCommishAccess() {
  sessionStorage.setItem('whg_commish', 'true');
  state.isCommish = true;
  document.body.classList.add('is-commish');
  renderNav();
  toast('Welcome, Commissioner! ⛳');
  if (state.currentRound && state.currentRound.status !== 'complete') {
    showPage(state.currentRound.status === 'in_progress' ? 'scores' : 'round');
  } else {
    showPage('round');
  }
}

function logoutCommish() {
  sessionStorage.removeItem('whg_commish');
  state.isCommish = false;
  document.body.classList.remove('is-commish');
  renderNav();
  showPage('stats');
  toast('Signed out.');
}

// ===== NAV =====
function renderNav() {
  const authBtn = document.getElementById('auth-btn');
  if (state.isCommish) {
    authBtn.textContent = 'Sign Out';
    authBtn.onclick = logoutCommish;
  } else {
    authBtn.textContent = 'Commish Login';
    authBtn.onclick = showCommishLogin;
  }
}

// Maps internal page ids → URL slugs (and back)
const PAGE_SLUGS = { round:'round', teams:'teams', scores:'scores', players:'players', stats:'stats', history:'history', howto:'guide', releases:'releases' };
const SLUG_PAGES = Object.fromEntries(Object.entries(PAGE_SLUGS).map(([k,v]) => [v,k]));

function showPage(id) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('nav [data-page]').forEach(b => b.classList.remove('active'));
  document.getElementById('page-' + id).classList.add('active');
  const btn = document.querySelector(`nav [data-page="${id}"]`);
  if (btn) btn.classList.add('active');

  // Update the browser URL to the clean slug (e.g. /guide, /round)
  const slug = PAGE_SLUGS[id] || id;
  history.replaceState({}, '', '/' + slug);

  if (id === 'round')   renderRoundPage();
  if (id === 'teams')   renderTeamsPage();
  if (id === 'scores')  renderScoresPage();
  if (id === 'stats')   renderStats();
  if (id === 'history') renderHistory();
  if (id === 'players') renderPlayersAdmin();
  // 'howto' page is static HTML — no render needed
}

// ===== DATA LOADING =====
async function loadPlayers() {
  if (!db) { state.players = SEED_PLAYERS; return; }
  const { data, error } = await db.from('players').select('*').order('avg_score', { ascending: true });
  if (error) {
    console.error('loadPlayers:', error);
    state.players = SEED_PLAYERS;
    return;
  }
  state.players = data || SEED_PLAYERS;
}

async function computeActivityData() {
  if (state.activityData) return state.activityData;
  if (!db) return (state.activityData = { totalTrackedRounds: 0, playerActivity: new Map() });

  const { data: rounds } = await db.from('rounds')
    .select('id').eq('status', 'complete').order('date', { ascending: false });
  const totalTrackedRounds = (rounds || []).length;
  if (!totalTrackedRounds) return (state.activityData = { totalTrackedRounds: 0, playerActivity: new Map() });

  const roundIds = rounds.map(r => r.id);
  const roundIndexMap = new Map(roundIds.map((id, i) => [id, i]));

  const { data: rps } = await db.from('round_players')
    .select('round_id, player_id').in('round_id', roundIds);

  const playerActivity = new Map();
  (rps || []).forEach(rp => {
    const offset = roundIndexMap.get(rp.round_id);
    if (offset === undefined) return;
    const cur = playerActivity.get(rp.player_id);
    if (cur === undefined || offset < cur) playerActivity.set(rp.player_id, offset);
  });

  return (state.activityData = { totalTrackedRounds, playerActivity });
}

function isInactivePlayer(id) {
  if (!state.activityData || state.activityData.totalTrackedRounds < 8) return false;
  const offset = state.activityData.playerActivity.get(id);
  return offset === undefined || offset > 7;
}

async function loadCurrentRound() {
  if (!db || !state.currentRoundId) return;
  const { data, error } = await db.from('rounds').select('*').eq('id', state.currentRoundId).single();
  if (error || !data) {
    state.currentRoundId = null;
    state.currentRound = null;
    localStorage.removeItem('whg_round_id');
    return;
  }
  state.currentRound = data;

  // Restore draft state from DB
  if (data.round_state) {
    state.holeWinners      = data.round_state.holeWinners      || {};
    state.cthWinners       = data.round_state.cthWinners       || { hole2: null, hole5: null };
    state.tiebreakerScores = data.round_state.tiebreakerScores || {};
    state.teamNarratives   = data.round_state.teamNarratives   || {};
    state.holeScores       = data.round_state.holeScores       || {};
    // Rounds balanced before stories were rebuilt from membership saved text but no meta.
    // Treat them as a plain balance so their cards regenerate instead of vanishing.
    const meta = data.round_state.teamStoryMeta;
    state.teamStoryMeta = meta
      ? { method: meta.method || null, pairs: meta.pairs || [], overflowTeams: meta.overflowTeams || [], adjustedTeams: meta.adjustedTeams || [] }
      : { method: Object.keys(state.teamNarratives).length ? 'balance' : null, pairs: [], overflowTeams: [], adjustedTeams: [] };
  }
  // Sync team scores from DB (source of truth over localStorage)
  if (data.team_scores && Object.keys(data.team_scores).length) {
    state.teamScores = data.team_scores;
    localStorage.setItem('whg_team_scores', JSON.stringify(state.teamScores));
  }

  if (data.status !== 'complete') {
    await loadRoundPlayers();
    // Stories always describe the players on the team right now. Rebuild in memory
    // only — the next commish edit saves; public viewers never write.
    refreshTeamNarratives({ save: false });
  }
}

async function loadRoundPlayers() {
  if (!db || !state.currentRoundId) return;
  const { data, error } = await db
    .from('round_players')
    .select('*, players(*)')
    .eq('round_id', state.currentRoundId);
  if (error) { console.error('loadRoundPlayers:', error); return; }

  state.roundPlayers = data || [];

  // Sync local state from DB
  state.checkedIn = new Set(state.roundPlayers.map(rp => rp.player_id));
  state.teamAssignments = {};
  state.scores = {};
  state.cthWinners = { hole2: null, hole5: null }; // can't reconstruct per-hole from DB
  state.paidIn = new Set();
  state.paidOut = new Set();

  state.roundPlayers.forEach(rp => {
    state.teamAssignments[rp.player_id] = rp.team || '';
    if (rp.score)   state.scores[rp.id] = rp.score;
    if (rp.paid_in) state.paidIn.add(rp.id);
    if (rp.paid_out) state.paidOut.add(rp.id);
  });
}

// ===== ROUND SETUP PAGE =====
function renderRoundPage() {
  const today = new Date().toISOString().split('T')[0];
  const r = state.currentRound;

  // Only players marked as commish (Players tab → Edit) — plus whoever is already
  // set on this round, so an edit never silently drops them.
  const sel = document.getElementById('round-commish');
  const curCommish = r && r.status !== 'complete' ? r.lead_commish_id : null;
  sel.innerHTML = '<option value="">— Select commish</option>' +
    state.players
      .filter(p => p.is_commish || p.id === curCommish)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(p => `<option value="${p.id}">${escHtml(p.name)}${venmoHandle(p.venmo) ? ` · @${escHtml(venmoHandle(p.venmo))}` : ''}</option>`)
      .join('');

  if (r && r.status !== 'complete') {
    document.getElementById('round-date').value     = r.date || today;
    document.getElementById('round-course').value   = r.course || 'Whitehaven';
    document.getElementById('round-buyin').value    = r.buyin_per_player ?? 12;
    document.getElementById('round-max').value      = r.max_players ?? '';
    sel.value = r.lead_commish_id || '';
    document.getElementById('round-badge-text').textContent = `Editing: ${r.date} at ${r.course}`;
    document.getElementById('round-active-badge').style.display = 'block';
    document.getElementById('clear-round-btn').style.display = '';
    showRsvpLink(r.id);
  } else {
    document.getElementById('round-date').value     = today;
    document.getElementById('round-course').value   = 'Whitehaven';
    document.getElementById('round-buyin').value    = 12;
    document.getElementById('round-max').value      = 24;
    sel.value = '';
    document.getElementById('round-active-badge').style.display = 'none';
    document.getElementById('clear-round-btn').style.display = 'none';
  }
  updateCalc();
}

function updateCalc() {
  const n     = playingRps().length || state.roundPlayers.length;
  const buyin = parseFloat(document.getElementById('round-buyin')?.value) || 0;
  const total     = n * buyin;
  const mainPool  = n * (buyin - 2);   // after $2/player CTH
  const teamWin   = mainPool * 0.75;   // 75% of main pool (assumes skins)
  const $id = id => document.getElementById(id);
  if ($id('calc-players'))  $id('calc-players').textContent  = n;
  if ($id('calc-pot'))      $id('calc-pot').textContent      = '$' + total.toFixed(0);
  if ($id('calc-team-win')) $id('calc-team-win').textContent = '$' + teamWin.toFixed(0);
}

async function saveRound() {
  const roundData = {
    date:             document.getElementById('round-date').value,
    course:           document.getElementById('round-course').value || 'Whitehaven',
    buyin_per_player: parseFloat(document.getElementById('round-buyin').value) || 12,
    cth_per_player:   2,
    status:           'setup',
    lead_commish_id:  document.getElementById('round-commish').value || null,
    max_players:      parseInt(document.getElementById('round-max').value) || null,
  };

  if (!roundData.date) { toast('Please select a date.'); return; }

  if (!db) {
    // Local mode
    state.currentRound = { id: 'local-round', ...roundData };
    toast('Round saved (local mode)! Assign players to teams.');
    showPage('teams');
    return;
  }

  let result;
  const isNew = !(state.currentRound && state.currentRound.status !== 'complete');
  const prevCommish = isNew ? null : (state.currentRound.lead_commish_id || null);
  if (!isNew) {
    result = await db.from('rounds').update(roundData).eq('id', state.currentRound.id).select().single();
  } else {
    result = await db.from('rounds').insert(roundData).select().single();
  }

  if (result.error) { toast('Error: ' + result.error.message); return; }

  state.currentRound  = result.data;
  state.currentRoundId = result.data.id;
  localStorage.setItem('whg_round_id', result.data.id);
  showRsvpLink(result.data.id);
  toast('Round saved! Assign players to teams.');
  // A new future round announces itself in the GroupMe chat.
  if (isNew && roundData.date > new Date().toISOString().split('T')[0]) {
    postToGroupMe('rsvp_open', result.data.id, 'RSVPs posted to GroupMe');
  } else if (!isNew) {
    // A raised cap opens spots: move people up from the waitlist (Sheila tags them).
    promoteWaitlist(result.data.id);
    // Commish set or changed on an upcoming round: tell the chat who to pay.
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
    if (roundData.lead_commish_id && roundData.lead_commish_id !== prevCommish && roundData.date >= today) {
      postToGroupMe('commish', result.data.id, 'Commish update posted to GroupMe');
    }
  }
  showPage('teams');
}

async function clearActiveRound() {
  const r = state.currentRound;
  const inProgress = r && r.status === 'in_progress';
  const label = r ? `${r.date} at ${r.course}` : 'the active round';
  const msg = inProgress
    ? `Delete ${label} for everyone?\n\nThis round is IN PROGRESS. Teams, check-ins, RSVPs and any scores entered so far will be permanently removed from every device. Finalized rounds and player stats are not affected.`
    : `Delete the draft round ${label} for everyone?\n\nCheck-ins, team letters and RSVPs for it will be removed from every device. Finalized rounds and player stats are not affected.`;
  if (!confirm(msg)) return;

  // The DB is the source of truth for the active round: every device re-adopts the newest
  // non-complete round on load. Forgetting it locally only brings it back on refresh, so
  // clearing means deleting the round row (round_players / rsvps cascade).
  if (db && state.currentRoundId) {
    const { error } = await db.from('rounds').delete()
      .eq('id', state.currentRoundId).neq('status', 'complete');
    if (error) { toast('Error clearing round: ' + error.message); return; }
  }

  state.currentRound    = null;
  state.currentRoundId  = null;
  state.roundPlayers    = [];
  state.checkedIn       = new Set();
  state.teamAssignments = {};
  state.scores          = {};
  state.teamScores      = {};
  state.holeWinners     = {};
  state.holeScores      = {};
  state.cthWinners      = { hole2: null, hole5: null };
  state.teamNarratives  = {};
  state.teamStoryMeta   = { method: null, pairs: [], overflowTeams: [], adjustedTeams: [] };
  state.paidIn          = new Set();
  state.paidOut         = new Set();
  localStorage.removeItem('whg_round_id');
  localStorage.removeItem('whg_team_scores');
  const rsvpSection = document.getElementById('rsvp-link-section');
  if (rsvpSection) rsvpSection.style.display = 'none';
  renderNav();
  renderRoundPage();
  toast('Round cleared for all devices. Start a new one below.');
}

// ===== TEAMS PAGE =====
async function renderTeamsPage() {
  if (!state.currentRound || state.currentRound.status === 'complete') {
    document.getElementById('no-round-teams').style.display = '';
    document.getElementById('teams-page-content').style.display = 'none';
    return;
  }
  document.getElementById('no-round-teams').style.display = 'none';
  document.getElementById('teams-page-content').style.display = '';

  // If round has saved players, sync state
  if (state.roundPlayers.length) {
    state.checkedIn = new Set(state.roundPlayers.map(rp => rp.player_id));
    state.roundPlayers.forEach(rp => {
      state.teamAssignments[rp.player_id] = rp.team || '';
    });
  }
  await computeActivityData();
  renderPlayerAssignList();
  renderTeamPreview();
  renderPairingsSection();
  if (state.isCommish && state.currentRound) renderRsvpSummary();
}

function renderPlayerAssignList() {
  const search = (document.getElementById('player-search')?.value || '').toLowerCase();
  const container = document.getElementById('assign-list');
  if (!container) return;

  // Load activity data if not yet available
  if (!state.activityData) {
    computeActivityData().then(() => renderPlayerAssignList());
    return;
  }

  const { totalTrackedRounds, playerActivity } = state.activityData;
  const useActivityFilter = totalTrackedRounds >= 8;

  const checkedCount = state.checkedIn.size;
  const countEl = document.getElementById('teams-player-count');
  if (countEl) countEl.textContent = `${checkedCount} checked in`;

  const allActive = state.players.filter(p => p.active !== false);

  // Split into active / inactive groups (guests — id starts with 'guest-' — always go in active)
  const activePlayers   = allActive.filter(p =>
    !useActivityFilter || p.id.toString().startsWith('guest-') ||
    (playerActivity.get(p.id) !== undefined && playerActivity.get(p.id) <= 7)
  ).sort((a, b) => a.name.localeCompare(b.name));

  const inactivePlayers = useActivityFilter
    ? allActive.filter(p =>
        !p.id.toString().startsWith('guest-') &&
        (playerActivity.get(p.id) === undefined || playerActivity.get(p.id) > 7)
      ).sort((a, b) => a.name.localeCompare(b.name))
    : [];

  // Search filter: apply to both groups
  const activeFiltered   = search ? activePlayers.filter(p => p.name.toLowerCase().includes(search)) : activePlayers;
  const inactiveFiltered = search ? inactivePlayers.filter(p => p.name.toLowerCase().includes(search)) : inactivePlayers;

  // Auto-expand inactive section if search found matches there
  const forceExpand = search && inactiveFiltered.length > 0;

  function buildRow(p, isInactiveRow) {
    const isIn  = state.checkedIn.has(p.id);
    const team  = state.teamAssignments[p.id] || '';
    const avg   = p.avg_score ? parseFloat(p.avg_score).toFixed(1) : '?';
    let avgLabel = avg;
    if (isInactiveRow) {
      const offset = playerActivity.get(p.id);
      avgLabel += offset === undefined ? ' · never' : ` · last ${offset}r ago`;
    }
    return `
      <div class="team-select-row${isInactiveRow ? ' inactive-player-row' : ''}">
        <input type="checkbox" ${isIn ? 'checked' : ''} onchange="togglePlayer('${p.id}', this.checked)"
          style="cursor:pointer;accent-color:var(--green);flex-shrink:0;">
        <span class="tsrow-name" title="${p.name}">${p.name}</span>
        <span class="tsrow-avg"${isInactiveRow ? ' style="width:auto;white-space:nowrap;"' : ''}>${avgLabel}</span>
        <select class="tsrow-select" onchange="assignTeam('${p.id}', this.value)" ${!isIn ? 'disabled' : ''}>
          <option value="">— Team</option>
          ${TEAMS.map(t => `<option value="${t}" ${team === t ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
      </div>
    `;
  }

  let html = '';

  if (useActivityFilter && inactivePlayers.length > 0) {
    // Active section header
    html += `
      <div style="margin-bottom:6px;display:flex;align-items:center;gap:10px;">
        <div class="section-label" style="margin:0;">Active Players</div>
        <div style="flex:1;height:1px;background:var(--border);"></div>
        <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);">${activePlayers.length} player${activePlayers.length !== 1 ? 's' : ''} · played in last 8 rounds</span>
      </div>
    `;
  }

  if (activeFiltered.length) {
    html += `<div class="assign-grid">${activeFiltered.map(p => buildRow(p, false)).join('')}</div>`;
  } else if (!search) {
    html += `<div style="font-size:13px;color:var(--text-muted);padding:8px 0;">No active players.</div>`;
  }

  if (useActivityFilter && inactivePlayers.length > 0) {
    const expanded = forceExpand || teamsInactiveExpanded;
    html += `
      <div class="inactive-section-toggle" onclick="toggleTeamsInactive()">
        <span>Inactive Players</span>
        <span>${inactivePlayers.length} player${inactivePlayers.length !== 1 ? 's' : ''} · ${expanded ? 'hide ▲' : 'expand ▼'}</span>
      </div>
      <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);margin-bottom:8px;margin-top:2px;">
        Hasn't played in the last 8 rounds — still selectable for check-in
      </div>
    `;
    if (expanded && inactiveFiltered.length) {
      html += `<div class="assign-grid">${inactiveFiltered.map(p => buildRow(p, true)).join('')}</div>`;
    } else if (expanded && search && !inactiveFiltered.length) {
      html += `<div style="font-size:13px;color:var(--text-muted);padding:4px 0;">No inactive players match.</div>`;
    }
  }

  container.innerHTML = html;
}

function toggleTeamsInactive() {
  teamsInactiveExpanded = !teamsInactiveExpanded;
  renderPlayerAssignList();
}

function togglePlayer(playerId, checked) {
  if (checked) {
    state.checkedIn.add(playerId);
    if (!state.teamAssignments[playerId]) state.teamAssignments[playerId] = '';
    persistCheckIn(playerId);
  } else {
    state.checkedIn.delete(playerId);
    markNarrativeAdjusted(state.teamAssignments[playerId]);
    delete state.teamAssignments[playerId];
    persistCheckOut(playerId);
    refreshTeamNarratives();
  }
  renderPlayerAssignList();
  renderTeamPreview();
  renderPairingsSection();
  updateCalc();
}

function assignTeam(playerId, team) {
  const prev = state.teamAssignments[playerId];
  state.teamAssignments[playerId] = team;
  markNarrativeAdjusted(prev);
  markNarrativeAdjusted(team);
  persistTeamAssignment(playerId);
  refreshTeamNarratives();
  renderTeamPreview();
}

// A hand edit after balancing is remembered per team; the story is rebuilt for the
// team's current players and carries this note rather than pretending the balancer chose it.
const NARRATIVE_ADJUSTED = "Stewards' adjustment after the draw.";
function markNarrativeAdjusted(team) {
  if (!team) return;
  const adj = state.teamStoryMeta.adjustedTeams;
  if (!adj.includes(team)) adj.push(team);
}

// Rebuilds every team's story from who is on it right now. Teams built entirely by
// hand (never balanced) have no story.
function refreshTeamNarratives({ save = true } = {}) {
  if (!state.teamStoryMeta.method) {
    state.teamNarratives = {};
  } else {
    state.teamNarratives = buildTeamNarratives(state.teamAssignments, [...state.checkedIn], state.teamStoryMeta);
  }
  if (save) saveRoundState();
}

function renderTeamPreview() {
  const container = document.getElementById('teams-preview');
  if (!container) return;

  const teams = getTeamGroupsByPlayerId();
  if (!Object.keys(teams).length) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;">No teams yet — check players in and assign a team letter above.</p>';
    return;
  }

  const teamEntries = Object.entries(teams).sort();
  // Clipboard text is what goes to the group chat: letters and names only.
  // Team stories are commish-facing and stay on the cards.
  const copyText = teamEntries.map(([t, players]) =>
    `Team ${t}\n` + players.map(p => p.name).join('\n')
  ).join('\n\n');

  container.innerHTML =
    `<div class="teams-preview-actions">` +
    `<button class="btn-copy-teams" onclick="copyTeamsToClipboard()" title="Copy all teams">Copy Teams</button>` +
    `<button class="btn-copy-teams" onclick="confirmPostToGroupMe('teams', state.currentRound?.id, 'Post the teams to GroupMe?', 'Teams posted to GroupMe')" title="Post teams to the GroupMe chat">Post Teams</button>` +
    `</div>` +
    `<div id="teams-preview-cards">` +
    teamEntries.map(([t, players]) => {
      const avgSum = players.reduce((s, p) => s + (parseFloat(p.avg_score) || 40), 0);
      const teamAvg = players.length ? (avgSum / players.length).toFixed(1) : '—';
      return `
        <div class="team-card">
          <div class="team-card-header">
            <span class="team-label" style="color:${TEAM_COLORS[t] || 'var(--green)'}">Team ${t}</span>
            <span class="team-score-badge">avg ${teamAvg}</span>
          </div>
          ${renderTeamNarrative(t)}
          ${players.map(p => `
            <div class="team-member">
              <span class="member-name">${p.name}</span>
              <span style="font-family:'DM Mono',monospace;font-size:11px;color:var(--text-muted)">
                ${p.avg_score ? parseFloat(p.avg_score).toFixed(1) : '?'}
              </span>
            </div>
          `).join('')}
        </div>
      `;
    }).join('') +
    `</div>`;

  // store copy text for the handler
  container.dataset.copyText = copyText;
}

function copyTeamsToClipboard() {
  const container = document.getElementById('teams-preview');
  const text = container?.dataset.copyText;
  if (!text) return;
  navigator.clipboard.writeText(text).then(() => toast('Teams copied!'));
}

function getTeamGroupsByPlayerId() {
  const teams = {};
  state.checkedIn.forEach(pid => {
    const team = state.teamAssignments[pid];
    if (team) {
      if (!teams[team]) teams[team] = [];
      const p = state.players.find(x => x.id === pid) || { id: pid, name: pid, avg_score: 40 };
      teams[team].push(p);
    }
  });
  return teams;
}

// ===== TEAM BALANCING =====

// Builds units: active pair groups become one entry; remaining players are individual entries.
function buildBalanceUnits(checkedIds) {
  const usedIds = new Set();
  const units = [];
  for (const group of state.pairGroups) {
    const members = group
      .filter(id => checkedIds.includes(id))
      .map(id => state.players.find(p => p.id === id) || { id, avg_score: 40 });
    if (members.length >= 2) {
      const avg = members.reduce((s, p) => s + (parseFloat(p.avg_score) || 40), 0) / members.length;
      units.push({ players: members, avg, pair: true });
      members.forEach(p => usedIds.add(p.id));
    }
  }
  checkedIds.filter(id => !usedIds.has(id)).forEach(id => {
    const p = state.players.find(x => x.id === id) || { id, avg_score: 40 };
    units.push({ players: [p], avg: parseFloat(p.avg_score) || 40, pair: false });
  });
  return units;
}

// We always play 3- or 4-man teams, or a mix. Given N players across T teams,
// each team gets 3 or 4 players: (N - 3T) teams get a 4th, the rest get 3.
function computeTeamSizes(total, numTeams) {
  if (numTeams <= 0) return [];
  if (numTeams * 3 > total || numTeams * 4 < total) {
    // Can't satisfy 3-or-4 constraint (too few or too many players) — distribute evenly.
    const base = Math.floor(total / numTeams);
    const extra = total % numTeams;
    return Array.from({ length: numTeams }, (_, i) => (i < extra ? base + 1 : base));
  }
  const extras = total - numTeams * 3;
  return Array.from({ length: numTeams }, (_, i) => (i < extras ? 4 : 3));
}

// Greedy assignment: walk the units strongest-first and send each one to the team
// that currently has the highest (weakest) average and still has room.
// Empty teams count as needing infinite help, so they fill first.
// `trace` (optional array) receives one entry per placement so the narrative can
// explain each decision.
function assignUnitsGreedy(units, numTeams, trace) {
  const total   = units.reduce((s, u) => s + u.players.length, 0);
  const targets = computeTeamSizes(total, numTeams);
  const sizes   = Array(numTeams).fill(0);
  const totals  = Array(numTeams).fill(0);
  const assignments = {};
  const sorted = [...units].sort((a, b) => a.avg - b.avg); // strongest (lowest) first
  for (const unit of sorted) {
    let best = -1, bestAvg = -Infinity;
    const skipped = [];
    for (let t = 0; t < numTeams; t++) {
      if (sizes[t] + unit.players.length > targets[t]) { skipped.push(TEAMS[t]); continue; }
      const cur = sizes[t] ? totals[t] / sizes[t] : Infinity; // empty team = infinite need
      if (cur > bestAvg) { bestAvg = cur; best = t; }
    }
    // Fallback: pair group too large for any team's remaining slots → team with most room
    let overflow = false;
    if (best === -1) {
      overflow = true;
      let maxRem = -Infinity;
      for (let t = 0; t < numTeams; t++) {
        const rem = targets[t] - sizes[t];
        if (rem > maxRem) { maxRem = rem; best = t; }
      }
    }
    if (trace) trace.push({
      unit,
      team: TEAMS[best],
      wasEmpty: sizes[best] === 0,
      teamAvgBefore: sizes[best] ? totals[best] / sizes[best] : null,
      skipped,
      overflow,
    });
    unit.players.forEach(p => {
      assignments[p.id] = TEAMS[best];
      sizes[best]++;
      totals[best] += parseFloat(p.avg_score) || 40;
    });
  }
  return assignments;
}

function runBalancer(method) {
  const checkedIds = [...state.checkedIn];
  if (!checkedIds.length) { toast('Check in players first!'); return; }

  const numTeams = Math.min(Math.ceil(checkedIds.length / 4), TEAMS.length);
  const units = buildBalanceUnits(checkedIds);
  if (method === 'shuffle') {
    // Small jitter keeps pairings and overall balance but varies who lands where
    units.forEach(u => { u.jitter = (Math.random() - 0.5) * 4; u.avg += u.jitter; });
  }
  const trace = [];
  const assignments = assignUnitsGreedy(units, numTeams, trace);

  Object.assign(state.teamAssignments, assignments);
  state.teamStoryMeta = {
    method,
    // Pairings the balancer honored, snapshotted so the coupled-entry line survives reloads.
    pairs: units.filter(u => u.pair).map(u => u.players.map(p => p.id)),
    overflowTeams: [...new Set(trace.filter(e => e.overflow).map(e => e.team))],
    adjustedTeams: [],
  };
  persistTeamAssignmentsBulk();
  refreshTeamNarratives();
  renderPlayerAssignList();
  renderTeamPreview();
  toast(method === 'shuffle' ? 'Teams reshuffled!' : 'Teams balanced by scoring average!');
}

function autoBalance()  { runBalancer('balance'); }
function shuffleTeams() { runBalancer('shuffle'); }

// ===== TEAM NARRATIVES =====
// Builds a two-line "bookmaker's card" per team from its current members:
// who heads the card (and any coupled entry), one note on form, and a morning line.

function playerAvg(p) { return parseFloat(p.avg_score) || 40; }
function fmtAvg(n)    { return n.toFixed(1); }
function listNames(names) {
  if (names.length <= 1) return names.join('');
  return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}
function isGuest(p) { return String(p.id).startsWith('guest-'); }

// Pick a phrasing that is stable for a given round but varies week to week.
function narrativeSeed() {
  const key = String(state.currentRound?.date || state.currentRound?.id || '');
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}
function pickPhrase(list, salt) {
  return list[(narrativeSeed() + salt) % list.length];
}

// How the anchor is described by their rank in today's field.
function rankTag(rank, total) {
  if (rank === 1) return pickPhrase(['the chalk', "the field's favorite", 'the shortest price on the board'], 1);
  if (rank === 2) return pickPhrase(['second choice in the betting', 'the second favorite'], 2);
  if (rank === 3) return pickPhrase(['third choice in the betting', 'the third favorite'], 3);
  if (rank >= total - 1) return pickPhrase(['a longer price than usual up top', 'an outsider carrying the card'], 4);
  return pickPhrase([`${rank}th pick of the field`, `a mid-price runner at ${rank}th`], 5);
}

// Morning line from the gap between the team's average and the field's.
function morningLine(teamAvg, fieldAvg) {
  const d = teamAvg - fieldAvg;
  if (d <= -0.75) return pickPhrase(['1-2, heavy favorite', 'the chalk at 1-2'], 6);
  if (d < -0.25)  return pickPhrase(['4-5, favored', 'favored at 4-5'], 7);
  if (d < 0.25)   return pickPhrase(['even money', 'even money, pick your poison'], 8);
  if (d < 0.75)   return pickPhrase(['5-2, live outsider', '5-2 and worth a look'], 9);
  return pickPhrase(['4-1, long shot', 'the long shot at 4-1'], 10);
}

function buildTeamNarratives(assignments, checkedIds, meta) {
  const field = checkedIds.map(id => state.players.find(p => p.id === id) || { id, name: 'Guest', avg_score: 40 });
  if (!field.length) return {};
  const fieldAvg = field.reduce((s, p) => s + playerAvg(p), 0) / field.length;
  const ranked = [...field].sort((a, b) => playerAvg(a) - playerAvg(b));
  const rankOf = p => ranked.findIndex(x => x.id === p.id) + 1;
  const shuffled = meta.method === 'shuffle';
  const overflowTeams = meta.overflowTeams || [];
  const adjustedTeams = meta.adjustedTeams || [];

  const teams = {};
  field.forEach(p => {
    const t = assignments[p.id];
    if (!t) return;
    (teams[t] = teams[t] || []).push(p);
  });

  const out = {};
  for (const [t, members] of Object.entries(teams)) {
    const teamAvg = members.reduce((s, p) => s + playerAvg(p), 0) / members.length;
    const salt = TEAMS.indexOf(t) + 1;

    // Line 1 — who heads the card, and any coupled entry.
    const sortedMembers = [...members].sort((a, b) => playerAvg(a) - playerAvg(b));
    const anchor = sortedMembers[0];
    // A coupled entry is a pairing the balancer honored whose members are all still on this team.
    const memberIds = new Set(members.map(p => p.id));
    const pairIds = (meta.pairs || [])
      .map(g => g.filter(id => memberIds.has(id)))
      .find(g => g.length >= 2);
    const pair = pairIds
      ? { players: pairIds.map(id => members.find(p => p.id === id)) }
      : null;
    if (pair) pair.avg = pair.players.reduce((s, p) => s + playerAvg(p), 0) / pair.players.length;
    const anchorAvg = parseFloat(anchor.avg_score) ? fmtAvg(playerAvg(anchor)) : '40.0 (no form)';
    const lead = shuffled
      ? pickPhrase(['After the reshuffle,', 'Post-draw,', 'On the redraw,'], salt)
      : '';
    let line1;
    if (pair) {
      const pairNames = pair.players.map(p => p.name);
      const pairIsAnchor = pair.players.some(p => p.id === anchor.id);
      if (pairIsAnchor) {
        line1 = `${lead ? lead + ' ' : ''}${listNames(pairNames)} run as a coupled entry at ${fmtAvg(pair.avg)}, ${rankTag(rankOf(anchor), field.length)}.`;
      } else {
        line1 = `${lead ? lead + ' ' : ''}${anchor.name} heads the card at ${anchorAvg}, with ${listNames(pairNames)} running as a coupled entry.`;
      }
    } else {
      line1 = `${lead ? lead + ' ' : ''}${anchor.name} heads the card at ${anchorAvg}, ${rankTag(rankOf(anchor), field.length)}.`;
    }
    if (lead) line1 = line1.charAt(0).toUpperCase() + line1.slice(1);

    // Line 2 — one note on form, then the morning line.
    const rest = sortedMembers.filter(p => p !== anchor && !(pair && pair.players.some(x => x.id === p.id)));
    const guests  = members.filter(isGuest);
    const rookies = members.filter(p => !isGuest(p) && p.rounds_played != null && p.rounds_played <= 3);
    const vets    = members.filter(p => (p.rounds_played || 0) >= 30);
    let note;
    if (guests.length) {
      note = `${listNames(guests.map(p => p.name))} ${guests.length > 1 ? 'are first-time starters' : 'is a first-time starter'} with no form to go on`;
    } else if (rookies.length) {
      const r = rookies[0];
      note = rookies.length > 1
        ? `${listNames(rookies.map(p => p.name))} are unproven at ${Math.max(...rookies.map(p => p.rounds_played))} starts or fewer`
        : `${r.name} is unproven at ${r.rounds_played} start${r.rounds_played === 1 ? '' : 's'}`;
    } else if (vets.length >= 2) {
      note = `${listNames(vets.map(p => `${p.name} (${p.rounds_played} starts)`))} carry the form`;
    } else if (rest.length) {
      note = `${listNames(rest.map(p => p.name))} ${pickPhrase(['complete the entry', 'fill out the card', 'make up the rest of the field', 'round out the ticket'], salt + 20)}`;
    } else {
      note = pickPhrase(['No surprises on the card', 'Nothing hidden in the form'], salt + 30);
    }
    if (overflowTeams.includes(t)) note += ', and this team took the overflow from an oversized coupled entry';

    out[t] = `${line1} ${note}. Morning line: ${morningLine(teamAvg, fieldAvg)}.`;
    if (adjustedTeams.includes(t)) out[t] += ' ' + NARRATIVE_ADJUSTED;
  }
  return out;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderTeamNarrative(team) {
  const text = state.teamNarratives[team];
  return text ? `<p class="team-narrative">${escapeHtml(text)}</p>` : '';
}

// ===== PAIRINGS =====

function renderPairingsSection() {
  const container = document.getElementById('pairings-list');
  if (!container) return;
  if (!state.pairGroups.length) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;margin:4px 0 8px;">None set — pairs will be honored during Auto-Balance and Shuffle.</p>';
    return;
  }
  container.innerHTML = state.pairGroups.map((group, idx) => {
    const names = group.map(id => state.players.find(p => p.id === id)?.name || '?').join(', ');
    const allIn  = group.every(id => state.checkedIn.has(id));
    return `<div class="pairing-row">
      <span class="pairing-names${allIn ? '' : ' pairing-partial'}">${names}</span>
      <button class="pairing-remove" onclick="removePairing(${idx})">×</button>
    </div>`;
  }).join('');
}

function addPairing() {
  const checkedPlayers = [...state.checkedIn]
    .map(id => state.players.find(p => p.id === id))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (checkedPlayers.length < 2) { toast('Check in at least 2 players first!'); return; }

  document.getElementById('pairing-picker-grid').innerHTML = checkedPlayers.map(p => `
    <label class="pairing-check-row">
      <input type="checkbox" value="${p.id}">
      <span>${p.name}</span>
    </label>
  `).join('');
  document.getElementById('pairing-picker').style.display = '';
  document.getElementById('add-pairing-btn').style.display = 'none';
}

function closePairingPicker() {
  document.getElementById('pairing-picker').style.display = 'none';
  document.getElementById('add-pairing-btn').style.display = '';
}

function confirmPairing() {
  const ids = [...document.querySelectorAll('#pairing-picker-grid input:checked')].map(cb => cb.value);
  if (ids.length < 2) { toast('Select at least 2 players!'); return; }
  state.pairGroups.push(ids);
  closePairingPicker();
  renderPairingsSection();
}

function removePairing(idx) {
  state.pairGroups.splice(idx, 1);
  renderPairingsSection();
}

// The players table has a unique name constraint, so a guest can't share a name with
// anyone already on the roster (active or inactive). Returns the clashing player or null.
function findPlayerByName(name) {
  const key = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!key) return null;
  return state.players.find(p => String(p.name || '').trim().toLowerCase().replace(/\s+/g, ' ') === key) || null;
}

function guestNameTakenMessage(name) {
  return `“${name.trim()}” is already on the roster. Give the guest a different name — add a last name or initial.`;
}

async function addGuest() {
  const name = prompt('Guest player name:');
  if (!name?.trim()) return;
  if (findPlayerByName(name)) { toast(guestNameTakenMessage(name)); return; }
  const avgInput = prompt(`Estimated average score for ${name.trim()} (e.g. 40):`);
  const avg = parseFloat(avgInput) || 40;

  if (!db) {
    const guest = { id: 'guest-' + Date.now(), name: name.trim(), avg_score: avg, rounds_played: 0 };
    state.players.push(guest);
    state.checkedIn.add(guest.id);
    state.teamAssignments[guest.id] = '';
    renderPlayerAssignList();
    renderTeamPreview();
    toast(`${name.trim()} added as guest!`);
    return;
  }

  const { data, error } = await db
    .from('players')
    .insert({ name: name.trim(), avg_score: avg, rounds_played: 0 })
    .select().single();

  if (error) { toast('Error: ' + error.message); return; }

  state.players.push(data);
  state.players.sort((a, b) => (a.avg_score || 99) - (b.avg_score || 99));
  state.checkedIn.add(data.id);
  state.teamAssignments[data.id] = '';
  persistCheckIn(data.id);
  renderPlayerAssignList();
  renderTeamPreview();
  toast(`${data.name} added as guest!`);
}

// ===== PASTE LIST =====
// Venmo handles are stored without the leading @ ("@Robby-Grant" → "Robby-Grant").
function venmoHandle(h) {
  const v = String(h ?? '').trim().replace(/^@+/, '').replace(/\s+/g, '');
  return v || null;
}

function escHtml(str) {
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// Lowercase and drop punctuation so "Joe J." and "joe j" compare the same.
function pasteNameKey(str) {
  return String(str).toLowerCase().replace(/[^\p{L}\p{N}$\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

// Drop list numbering and bullets: "12. Terrence (T$)", "- Joe", "• Dick" → the name.
function stripListMarker(line) {
  return String(line).replace(/^[\s\-–—•*·>]*(\d{1,2}\s*[.)\-:]\s*)?/u, '').trim();
}

// A commish's own teams, pasted from GroupMe. A line like "Team 1", "Team A:",
// "Group 2 -" or "Team 3: Dick, Joe, Lee" starts a team; the names under it (one
// per line, or split by commas, slashes, "&" or "and") belong to it until the next
// heading. Anything before the first heading is chatter and is ignored. Returns
// null when there are no headings, so a plain name list stays a check-in list.
const PASTE_TEAM_HEADING = /^[^\p{L}\p{N}]*(?:team|group|grp)\s*#?\s*([A-Za-z]|\d{1,2})(?![\p{L}\p{N}])\s*[:.)\-–—]*\s*(.*)$/iu;
function parsePastedTeams(text) {
  const teams = [];
  let open = false; // a blank line after a team's names closes it; notes after that are ignored
  for (const line of String(text).split('\n')) {
    const m = line.trim().match(PASTE_TEAM_HEADING);
    if (m) { teams.push({ label: m[1].toUpperCase(), names: splitPastedNames(m[2]) }); open = true; continue; }
    if (!teams.length) continue;
    if (!line.trim()) { if (teams.at(-1).names.length) open = false; continue; }
    if (open && !looksLikeChatter(line)) teams.at(-1).names.push(...splitPastedNames(line));
  }
  if (!teams.length) return null;
  // Letters: keep "Team B" as B when every heading is a letter, otherwise A, B, C… in order.
  const byLetter = teams.every(t => TEAMS.includes(t.label)) && new Set(teams.map(t => t.label)).size === teams.length;
  teams.forEach((t, i) => { t.letter = byLetter ? t.label : TEAMS[i]; });
  return teams;
}

// "Keeping 2 scores. Putt everything." is a note, not a name: names are short.
function looksLikeChatter(line) {
  const words = stripListMarker(line).split(/\s+/).filter(Boolean);
  return words.length > 4 || /[.!?]\s+\S/.test(line);
}

function splitPastedNames(line) {
  return String(line)
    .split(/\s*(?:,|\/|&|\+|;|\band\b)\s*/i)
    .map(stripListMarker)
    .filter(n => pasteNameKey(n));
}

function pasteCandidates(pool, token) {
  const words = token.split(' ');
  const parts = p => pasteNameKey(p.name).split(' ');

  // 1. Exact full name
  let candidates = pool.filter(p => pasteNameKey(p.name) === token);

  // 2. First name only (single word in paste)
  if (!candidates.length && words.length === 1) {
    candidates = pool.filter(p => parts(p)[0] === token);
  }

  // 3. Last name only (single word in paste)
  if (!candidates.length && words.length === 1) {
    candidates = pool.filter(p => parts(p).at(-1) === token);
  }

  // 4. First name + last initial (e.g. "John M" or "Joe J." → "Joe Jones")
  if (!candidates.length && words.length === 2 && words[1].length === 1) {
    candidates = pool.filter(p => {
      const ps = parts(p);
      return ps.length > 1 && ps[0] === words[0] && ps.at(-1).startsWith(words[1]);
    });
  }

  // 5. Contains fallback
  if (!candidates.length) {
    candidates = pool.filter(p => {
      const pName = pasteNameKey(p.name);
      return pName.includes(token) || token.includes(pName);
    });
  }

  return [...new Map(candidates.map(p => [p.id, p])).values()];
}

// preferred: ids of players RSVP'd or checked in for this round. When a name like
// "Joe" fits several roster players and exactly one of them is preferred, it's them.
function matchPastedNames(lines, players, preferred = new Set()) {
  const active   = players.filter(p => p.active !== false);
  const inactive = players.filter(p => p.active === false);
  const results = [];

  for (const raw of lines) {
    const token = pasteNameKey(stripListMarker(raw));
    if (!token) continue;

    // Active players first; inactive only if nobody active fits.
    let unique = pasteCandidates(active, token);
    if (!unique.length) unique = pasteCandidates(inactive, token);
    if (unique.length > 1) {
      const pick = unique.filter(p => preferred.has(p.id));
      if (pick.length === 1) unique = pick;
    }

    if (unique.length === 1) {
      results.push({ raw, matched: unique[0], ambiguous: [] });
    } else if (unique.length > 1) {
      results.push({ raw, matched: null, ambiguous: unique });
    } else {
      results.push({ raw, matched: null, ambiguous: [] });
    }
  }
  return results;
}

// Dropdown for an unresolved pasted name: likely matches first, then every
// player on the roster (inactive included) so the commish can pick anyone.
function pastePlayerPicker(rowIndex, suggested) {
  const opt = p => `<option value="${escHtml(p.id)}">${escHtml(p.name)}${p.active === false ? ' (inactive)' : ''}${state.checkedIn.has(p.id) ? ' ✓' : ''}</option>`;
  const suggestedIds = new Set(suggested.map(p => p.id));
  const rest = state.players
    .filter(p => !suggestedIds.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  return `<select onchange="resolvePastedName(${rowIndex}, this.value)" style="flex:1;min-width:140px;padding:5px 8px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--warm-white);">
      <option value="">— Pick player</option>
      ${suggested.length ? `<optgroup label="Likely matches">${suggested.map(opt).join('')}</optgroup>` : ''}
      <optgroup label="All players">${rest.map(opt).join('')}</optgroup>
    </select>`;
}

function openPasteModal() {
  document.getElementById('paste-input-section').style.display = '';
  document.getElementById('paste-results-section').style.display = 'none';
  document.getElementById('paste-textarea').value = '';
  document.getElementById('paste-modal').classList.add('open');
  setTimeout(() => document.getElementById('paste-textarea').focus(), 150);
}

function closePasteModal() {
  document.getElementById('paste-modal').classList.remove('open');
}

// Unresolved rows of the last paste, with the team letter each one belongs to ('' = check-in only).
let pasteRows = [];

// Players RSVP'd (not waitlisted) or already checked in for the current round.
async function pastePreferredIds() {
  const ids = new Set(state.checkedIn);
  if (db && state.currentRound) {
    const { data } = await db.from('rsvps').select('player_id')
      .eq('round_id', state.currentRound.id).eq('waitlisted', false);
    (data || []).forEach(r => { if (r.player_id) ids.add(r.player_id); });
  }
  return ids;
}

async function submitPasteList() {
  const text = document.getElementById('paste-textarea').value;
  const teams = parsePastedTeams(text);
  const preferred = await pastePreferredIds();
  if (teams) { submitPastedTeams(teams, preferred); return; }
  const lines = text.split('\n').filter(l => l.trim().length > 0);
  if (!lines.length) { toast('Paste some names first!'); return; }

  const results = matchPastedNames(lines, state.players, preferred);
  results.forEach(r => { r.team = ''; });

  // Bulk check in all matched players (single re-render at end)
  let checkedCount = 0;
  for (const r of results) {
    if (r.matched) {
      if (!state.checkedIn.has(r.matched.id)) {
        state.checkedIn.add(r.matched.id);
        if (!state.teamAssignments[r.matched.id]) state.teamAssignments[r.matched.id] = '';
      }
      checkedCount++;
    }
  }
  persistTeamAssignmentsBulk();
  // Auto-expand inactive section if any matched player is inactive
  if (!teamsInactiveExpanded && results.some(r => r.matched && isInactivePlayer(r.matched.id))) {
    teamsInactiveExpanded = true;
  }
  renderPlayerAssignList();
  renderTeamPreview();
  updateCalc();

  // Switch to results view
  document.getElementById('paste-input-section').style.display = 'none';
  document.getElementById('paste-results-section').style.display = '';
  document.getElementById('paste-success-msg').textContent =
    `✅ ${checkedCount} player${checkedCount !== 1 ? 's' : ''} checked in`;

  renderPasteUnresolved(results.filter(r => !r.matched));
}

// Teams pasted from the chat: check everyone in on their team, take everyone else
// off a team (they're checked in but not playing), and lock nothing in yet.
function submitPastedTeams(teams, preferred) {
  if (teams.length > TEAMS.length) { toast(`That's ${teams.length} teams — Sheila handles up to ${TEAMS.length}.`); return; }
  if (!teams.some(t => t.names.length)) { toast('No names found under the team headings.'); return; }

  const results = [];
  for (const t of teams) {
    for (const r of matchPastedNames(t.names, state.players, preferred)) { r.team = t.letter; results.push(r); }
  }

  const onPasted = new Set();
  for (const r of results) {
    if (!r.matched) continue;
    state.checkedIn.add(r.matched.id);
    state.teamAssignments[r.matched.id] = r.team;
    onPasted.add(r.matched.id);
  }
  const leftOff = [...state.checkedIn].filter(id => !onPasted.has(id) && state.teamAssignments[id]);
  leftOff.forEach(id => { state.teamAssignments[id] = ''; });

  // These teams were made by hand, so there are no bookmaker's cards.
  state.teamStoryMeta = { method: null, pairs: [], overflowTeams: [], adjustedTeams: [] };
  refreshTeamNarratives();
  persistTeamAssignmentsBulk();
  if (!teamsInactiveExpanded && results.some(r => r.matched && isInactivePlayer(r.matched.id))) {
    teamsInactiveExpanded = true;
  }
  renderPlayerAssignList();
  renderTeamPreview();
  updateCalc();

  document.getElementById('paste-input-section').style.display = 'none';
  document.getElementById('paste-results-section').style.display = '';
  document.getElementById('paste-success-msg').textContent = pasteTeamsSummary();

  const offNames = [...state.checkedIn]
    .filter(id => !state.teamAssignments[id])
    .map(id => state.players.find(p => p.id === id)?.name).filter(Boolean);
  renderPasteUnresolved(results.filter(r => !r.matched), offNames);
}

function pasteTeamsSummary() {
  const counts = {};
  for (const id of state.checkedIn) {
    const t = state.teamAssignments[id];
    if (t) counts[t] = (counts[t] || 0) + 1;
  }
  const parts = TEAMS.filter(t => counts[t]).map(t => `${t} (${counts[t]})`);
  const n = Object.values(counts).reduce((a, b) => a + b, 0);
  return `✅ ${n} player${n !== 1 ? 's' : ''} on teams: ${parts.join(' · ')}`;
}

function renderPasteUnresolved(unresolved, offNames = []) {
  pasteRows = unresolved;
  const unresolvedList = document.getElementById('paste-unresolved-list');
  const offNote = offNames.length
    ? `<div style="font-size:13px;color:var(--text-muted);margin-bottom:12px;line-height:1.5;">Checked in but not on a pasted team: <strong style="color:var(--text);">${offNames.map(escHtml).join(', ')}</strong>. They won't count toward the pot — uncheck them on the Teams tab or give them a team.</div>`
    : '';

  if (!unresolved.length) {
    unresolvedList.innerHTML = offNote;
    return;
  }

  unresolvedList.innerHTML = offNote +
    `<div style="font-size:13px;font-weight:600;color:var(--text-muted);margin-bottom:8px;">⚠️ ${unresolved.length} unresolved name${unresolved.length !== 1 ? 's' : ''}</div>` +
    unresolved.map((r, i) => `
      <div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--border);flex-wrap:wrap;" id="paste-row-${i}">
        <span style="font-family:'DM Mono',monospace;font-size:13px;min-width:80px;flex-shrink:0;">${r.team ? `<span style="color:var(--gold);font-weight:600;">${r.team}</span> · ` : ''}${escHtml(r.raw)}</span>
        ${pastePlayerPicker(i, r.ambiguous)}
        <button class="btn btn-outline btn-sm" onclick="resolvePastedNameGuest('${escHtml(r.raw).replace(/'/g, "\\'")}', ${i})">+ Add Guest</button>
        <button class="btn btn-outline btn-sm" style="color:var(--text-muted);" onclick="dismissPasteRow(${i})">Skip</button>
      </div>
    `).join('');
}

function resolvePastedName(rowIndex, playerId) {
  if (!playerId) return;
  const player = state.players.find(p => p.id === playerId);
  if (!player) return;
  const team = pasteRows[rowIndex]?.team || '';
  if (team) {
    state.checkedIn.add(playerId);
    state.teamAssignments[playerId] = team;
    persistTeamAssignment(playerId);
    if (isInactivePlayer(playerId)) teamsInactiveExpanded = true;
    renderPlayerAssignList();
    renderTeamPreview();
    updateCalc();
    dismissPasteRow(rowIndex);
    document.getElementById('paste-success-msg').textContent = pasteTeamsSummary();
    return;
  }
  if (!state.checkedIn.has(playerId)) {
    state.checkedIn.add(playerId);
    if (!state.teamAssignments[playerId]) state.teamAssignments[playerId] = '';
    persistCheckIn(playerId);
    if (isInactivePlayer(playerId)) teamsInactiveExpanded = true;
    renderPlayerAssignList();
    renderTeamPreview();
    updateCalc();
  }
  dismissPasteRow(rowIndex);
  bumpPasteCount();
}

function bumpPasteCount() {
  const el = document.getElementById('paste-success-msg');
  const n = parseInt(el.textContent.match(/\d+/)?.[0] || '0') + 1;
  el.textContent = `✅ ${n} player${n !== 1 ? 's' : ''} checked in`;
}

async function resolvePastedNameGuest(name, rowIndex) {
  if (findPlayerByName(name)) {
    const alt = prompt(`${guestNameTakenMessage(name)}\n\nGuest player name:`, name);
    if (!alt?.trim()) return;
    if (findPlayerByName(alt)) { toast(guestNameTakenMessage(alt)); return; }
    name = alt.trim();
  }
  const avgInput = prompt(`Estimated average score for ${name} (e.g. 40):`);
  const avg = parseFloat(avgInput) || 40;

  if (!db) {
    const guest = { id: 'guest-' + Date.now(), name: name.trim(), avg_score: avg, rounds_played: 0 };
    state.players.push(guest);
    state.checkedIn.add(guest.id);
    state.teamAssignments[guest.id] = '';
    renderPlayerAssignList();
    renderTeamPreview();
    toast(`${name} added as guest!`);
  } else {
    const { data, error } = await db.from('players')
      .insert({ name: name.trim(), avg_score: avg, rounds_played: 0 })
      .select().single();
    if (error) { toast('Error: ' + error.message); return; }
    state.players.push(data);
    state.players.sort((a, b) => (a.avg_score || 99) - (b.avg_score || 99));
    state.checkedIn.add(data.id);
    state.teamAssignments[data.id] = '';
    persistCheckIn(data.id);
    renderPlayerAssignList();
    renderTeamPreview();
    toast(`${data.name} added as guest!`);
  }

  dismissPasteRow(rowIndex);
  const team = pasteRows[rowIndex]?.team || '';
  if (team) {
    const guest = state.players.find(p => pasteNameKey(p.name) === pasteNameKey(name));
    if (guest) {
      state.teamAssignments[guest.id] = team;
      persistTeamAssignment(guest.id);
      renderPlayerAssignList();
      renderTeamPreview();
      updateCalc();
    }
    document.getElementById('paste-success-msg').textContent = pasteTeamsSummary();
    return;
  }
  bumpPasteCount();
}

function dismissPasteRow(rowIndex) {
  const row = document.getElementById(`paste-row-${rowIndex}`);
  if (row) row.style.display = 'none';
}

async function saveTeams() {
  const assigned = [...state.checkedIn].filter(id => state.teamAssignments[id]);
  if (!assigned.length) { toast('Assign at least one player to a team!'); return; }
  if (!state.currentRound) { toast('No active round. Set up a round first.'); return; }

  if (!db) {
    // Local mode: synthesize round_players from state
    state.roundPlayers = [...state.checkedIn].map(pid => {
      const p = state.players.find(x => x.id === pid) || { id: pid, name: pid, avg_score: 40 };
      return {
        id: 'rp-' + pid,
        round_id: state.currentRound.id,
        player_id: pid,
        team: state.teamAssignments[pid] || null,
        score: null, holes_won: 0, cth_winner: false, paid_in: false, paid_out: false,
        players: p,
      };
    });
    state.currentRound.status = 'in_progress';
    toast('Teams locked in!');
    showPage('scores');
    return;
  }

  // Setup-phase auto-save already wrote round_players. Just flip status.
  await persistTeamAssignmentsBulk();
  const { error } = await db.from('rounds')
    .update({ status: 'in_progress' })
    .eq('id', state.currentRound.id);
  if (error) { toast('Error: ' + error.message); return; }
  state.currentRound.status = 'in_progress';

  await loadRoundPlayers();
  toast('Teams locked in! Ready to enter scores.');
  showPage('scores');
}

// ===== SCORES PAGE =====
async function renderScoresPage() {
  if (db && state.currentRoundId) await loadRoundPlayers();

  const subtitle   = document.getElementById('scores-subtitle');
  const noRound    = document.getElementById('no-round-scores');
  const mainCard   = document.getElementById('scores-main-card');
  const skinsCard  = document.getElementById('skins-card');
  const finalizeBtn = document.getElementById('finalize-btn');

  if (!state.currentRound || !state.roundPlayers.length) {
    noRound.style.display   = '';
    mainCard.style.display  = 'none';
    if (skinsCard)  skinsCard.style.display  = 'none';
    document.getElementById('payout-card').style.display = 'none';
    document.getElementById('winner-banner').classList.remove('show');
    return;
  }

  noRound.style.display  = 'none';
  mainCard.style.display = '';

  const r = state.currentRound;
  if (subtitle) subtitle.textContent = `${r.date} · ${r.course} · ${playingRps().length || state.roundPlayers.length} players`;

  // Show commish-only elements
  if (state.isCommish) {
    if (skinsCard)    skinsCard.style.display   = 'block';
    if (finalizeBtn)  finalizeBtn.style.display = '';
    document.getElementById('payout-th-paidin').style.display  = '';
    document.getElementById('payout-th-paidout').style.display = '';
    const editTeamsBtn = document.getElementById('edit-teams-btn');
    if (editTeamsBtn) editTeamsBtn.style.display = r.status !== 'complete' ? '' : 'none';
  }

  renderTeamScoreCards();
  renderSkinsSection();
  calcAndRenderPayouts();
}

function renderTeamScoreCards() {
  const container = document.getElementById('score-teams');
  if (!container) return;

  const teams = getTeamGroupsByRpId();
  if (!Object.keys(teams).length) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:14px;">No teams assigned. Go to Teams first.</p>';
    return;
  }

  container.innerHTML = Object.entries(teams).sort().map(([t, rps]) => {
    const manualScore = state.teamScores[t];
    return `
      <div class="team-card" id="tcard-${t}">
        <div class="team-card-header">
          <span class="team-label" style="color:${TEAM_COLORS[t] || 'var(--green)'}">Team ${t}</span>
          ${state.isCommish
            ? `<input type="number" inputmode="decimal" class="team-score-input" placeholder="Score"
                 min="-99" max="200" value="${manualScore === undefined ? '' : manualScore}"
                 oninput="updateTeamScore('${t}', this.value)" id="tbadge-${t}">`
            : `<span class="team-score-badge" id="tbadge-${t}">${manualScore ?? '—'}</span>`
          }
        </div>
        ${renderTeamNarrative(t)}
        <div class="section-label" style="font-size:10px;margin:8px 0 4px;">Individual Scores</div>
        ${rps.map(rp => `
          <div class="team-member">
            <div>
              <div class="member-name">${rp.players.name}</div>
              <div style="font-size:11px;color:var(--text-muted);font-family:'DM Mono',monospace;">
                avg ${rp.players.avg_score ? parseFloat(rp.players.avg_score).toFixed(1) : '?'}
              </div>
            </div>
            ${state.isCommish
              ? `<input type="number" inputmode="decimal" class="member-score-input" placeholder="—" min="-99" max="99"
                   value="${state.scores[rp.id] !== undefined ? state.scores[rp.id] : ''}"
                   oninput="updateScore('${rp.id}', this.value)">`
              : `<span style="font-family:'DM Mono',monospace;font-size:14px;font-weight:500;">
                   ${state.scores[rp.id] || '—'}
                 </span>`
            }
          </div>
        `).join('')}
      </div>
    `;
  }).join('');
}

function updateTeamScore(team, val) {
  const parsed = parseInt(val);
  if (!isNaN(parsed)) {
    state.teamScores[team] = parsed;
  } else {
    delete state.teamScores[team];
  }
  localStorage.setItem('whg_team_scores', JSON.stringify(state.teamScores));
  calcAndRenderPayouts();
  if (db && state.currentRound) {
    showSavingStatus();
    debounce('teamScores', async () => {
      await db.from('rounds').update({ team_scores: state.teamScores }).eq('id', state.currentRound.id);
      showSavedStatus();
    });
  }
}

// Who actually played: checked-in players who were put on a team. Anyone checked in
// but left off every team (a no-show) doesn't pay in and doesn't count toward the pot.
function playingRps() {
  return state.roundPlayers.filter(rp => rp.team);
}

function getTeamGroupsByRpId() {
  const teams = {};
  state.roundPlayers.forEach(rp => {
    if (!rp.team) return;
    if (!teams[rp.team]) teams[rp.team] = [];
    teams[rp.team].push(rp);
  });
  return teams;
}


function updateScore(rpId, val) {
  const parsed = parseInt(val);
  if (!isNaN(parsed)) {
    state.scores[rpId] = parsed;
  } else {
    delete state.scores[rpId];
  }
  if (db && state.currentRound) {
    showSavingStatus();
    debounce('score-' + rpId, async () => {
      await db.from('round_players').update({ score: state.scores[rpId] ?? null }).eq('id', rpId);
      showSavedStatus();
    });
  }
}

// ===== SKINS / CTH SECTION =====
function renderSkinsSection() {
  const skinsCard = document.getElementById('skins-card');
  if (!skinsCard || !state.isCommish) return;

  const allRps = playingRps()
    .sort((a, b) => (a.players?.name || '').localeCompare(b.players?.name || ''));

  // Hole winner dropdowns
  document.getElementById('skins-holes').innerHTML = Array.from({ length: 9 }, (_, i) => {
    const hole   = i + 1;
    const winner = state.holeWinners[hole] || '';
    return `
      <div class="skins-row">
        <span class="hole-label">Hole ${hole}</span>
        <select class="skins-select" onchange="setHoleWinner(${hole}, this.value)">
          <option value="">— No skin</option>
          ${allRps.map(rp => `
            <option value="${rp.id}" ${winner === rp.id ? 'selected' : ''}>
              ${rp.players.name} (${rp.team})
            </option>
          `).join('')}
        </select>
      </div>
    `;
  }).join('');

  // CTH — two dropdowns, one per par-3 hole
  document.getElementById('cth-players').innerHTML = `
    <div class="skins-row">
      <span class="hole-label">Hole 2</span>
      <select class="skins-select" onchange="setCTHWinner(2, this.value)">
        ${allRps.reduce((opts, rp) => opts + `
          <option value="${rp.id}" ${state.cthWinners.hole2 === rp.id ? 'selected' : ''}>
            ${rp.players.name} (${rp.team})
          </option>`, '<option value="">— No winner</option>')}
      </select>
    </div>
    <div class="skins-row">
      <span class="hole-label">Hole 5</span>
      <select class="skins-select" onchange="setCTHWinner(5, this.value)">
        ${allRps.reduce((opts, rp) => opts + `
          <option value="${rp.id}" ${state.cthWinners.hole5 === rp.id ? 'selected' : ''}>
            ${rp.players.name} (${rp.team})
          </option>`, '<option value="">— No winner</option>')}
      </select>
    </div>
  `;
}

function setHoleWinner(hole, rpId) {
  if (rpId) state.holeWinners[hole] = rpId;
  else delete state.holeWinners[hole];
  saveRoundState();
  calcAndRenderPayouts();
}

function setCTHWinner(hole, rpId) {
  if (hole === 2) state.cthWinners.hole2 = rpId || null;
  if (hole === 5) state.cthWinners.hole5 = rpId || null;
  saveRoundState();
  calcAndRenderPayouts();
}

function togglePaidIn(rpId, checked) {
  if (checked) state.paidIn.add(rpId);
  else state.paidIn.delete(rpId);
}

function togglePaidOut(rpId, checked) {
  if (checked) state.paidOut.add(rpId);
  else state.paidOut.delete(rpId);
}

// ===== PAYOUT CALCULATIONS =====
function calcPayoutData() {
  const teams = getTeamGroupsByRpId();
  const r     = state.currentRound;

  // Use manually-entered team scores
  const teamScores = {};
  Object.keys(teams).forEach(t => {
    const s = state.teamScores[t];
    if (typeof s === 'number' && !isNaN(s)) teamScores[t] = s;
  });

  if (!Object.keys(teamScores).length) return null;

  const minScore = Math.min(...Object.values(teamScores));
  let winningTeams = Object.entries(teamScores).filter(([, s]) => s === minScore).map(([t]) => t);
  const tiedTeams = winningTeams.length > 1 ? [...winningTeams] : [];

  // Apply tiebreaker: hole 9 down to 1
  if (winningTeams.length > 1) {
    for (let h = 9; h >= 1; h--) {
      const hScores = winningTeams.map(t => state.tiebreakerScores[t]?.[h]);
      if (hScores.some(s => s === undefined)) break; // not all entered yet
      const minH = Math.min(...hScores);
      const resolved = winningTeams.filter(t => state.tiebreakerScores[t][h] === minH);
      if (resolved.length < winningTeams.length) { winningTeams = resolved; break; }
    }
  }

  const n        = playingRps().length;
  const buyin    = parseFloat(r.buyin_per_player) || 12;
  const totalPot = n * buyin;
  const cthPool  = n * 2;                // $1/hole × 2 CTH holes
  const mainPool = n * (buyin - 2);      // remaining $10/player

  // Skins
  const skinsPerRp = {};
  Object.values(state.holeWinners).forEach(rpId => {
    skinsPerRp[rpId] = (skinsPerRp[rpId] || 0) + 1;
  });
  const totalSkins  = Object.values(state.holeWinners).length;
  const hasSkins    = totalSkins > 0;
  const skinPool    = hasSkins ? mainPool * 0.25 : 0;
  const teamWinPool = mainPool - skinPool; // 75% if skins, 100% if not
  const skinValue   = hasSkins ? skinPool / totalSkins : 0;

  const winnerRps = winningTeams.flatMap(t => teams[t] || []);
  const perWin    = winnerRps.length > 0 ? teamWinPool / winnerRps.length : 0;

  // CTH — $1/player per hole, split between hole 2 and hole 5 winners
  const cthHalfPool = cthPool / 2;

  return {
    teams, teamScores, winningTeams, tiedTeams, n, totalPot, cthPool, teamWinPool, skinPool,
    perWin, skinsPerRp, skinValue, cthHalfPool, minScore,
  };
}

function calcAndRenderPayouts() {
  const teams         = getTeamGroupsByRpId();
  const hasTeamScore  = Object.values(state.teamScores).some(s => typeof s === 'number' && !isNaN(s));

  const banner     = document.getElementById('winner-banner');
  const payoutCard = document.getElementById('payout-card');
  if (!hasTeamScore || !Object.keys(teams).length) {
    if (banner)     banner.classList.remove('show');
    if (payoutCard) payoutCard.style.display = 'none';
    return;
  }

  const d = calcPayoutData();
  if (!d) return;

  // Highlight winning team cards; for public view update the static badge
  Object.entries(d.teamScores).forEach(([t]) => {
    const card = document.getElementById('tcard-' + t);
    if (card) card.classList.toggle('winning', d.winningTeams.includes(t));
    if (!state.isCommish) {
      const badge = document.getElementById('tbadge-' + t);
      if (badge) {
        badge.textContent = d.teamScores[t];
        badge.className   = 'team-score-badge' + (d.winningTeams.includes(t) ? ' winner' : '');
      }
    }
  });

  // Tiebreaker card
  const tbCard = document.getElementById('tiebreaker-card');
  if (d.tiedTeams.length > 1) {
    renderTiebreaker(d.tiedTeams, d.winningTeams);
  } else if (tbCard) {
    tbCard.style.display = 'none';
  }

  // Winner banner
  if (banner) {
    banner.classList.add('show');
    const stillTied = d.tiedTeams.length > 1 && d.winningTeams.length > 1;
    document.getElementById('winner-team-name').textContent = stillTied
      ? `Teams ${d.tiedTeams.join(' & ')} — Tied`
      : `Team ${d.winningTeams.join(' & ')} Wins! 🏆`;
    document.getElementById('winner-detail').textContent = stillTied
      ? `Score: ${d.minScore} — Enter tiebreaker below ↓`
      : `Score: ${d.minScore} — Team win pool: $${d.teamWinPool.toFixed(2)}`;
  }

  // Payout card
  if (payoutCard) payoutCard.style.display = 'block';

  const statsEl = document.getElementById('payout-stats');
  if (statsEl) statsEl.innerHTML = `
    <div class="payout-stat">
      <div class="value">${d.n}</div>
      <div class="label">Players</div>
    </div>
    <div class="payout-stat">
      <div class="value">$${d.totalPot.toFixed(0)}</div>
      <div class="label">Total Pot</div>
    </div>
    <div class="payout-stat">
      <div class="value">$${d.perWin.toFixed(2)}</div>
      <div class="label">Per Winner</div>
    </div>
  `;

  const allRps = Object.values(d.teams).flat();
  const extraCols = state.isCommish ? `
    <th style="font-size:11px;color:var(--text-muted);font-family:'DM Mono',monospace;">Paid In</th>
    <th style="font-size:11px;color:var(--text-muted);font-family:'DM Mono',monospace;">Paid Out</th>
  ` : '';

  let rows = '';
  allRps.forEach(rp => {
    const isWin  = d.winningTeams.includes(rp.team);
    const teamW  = isWin ? d.perWin : 0;
    const skinW  = (d.skinsPerRp[rp.id] || 0) * d.skinValue;
    const cthW   = (state.cthWinners.hole2 === rp.id ? d.cthHalfPool : 0)
                 + (state.cthWinners.hole5 === rp.id ? d.cthHalfPool : 0);
    const total  = teamW + skinW + cthW;
    const tColor = TEAM_COLORS[rp.team] || '#2d5a40';
    const paidCols = state.isCommish ? `
      <td>
        <label class="paid-label">
          <input type="checkbox" ${state.paidIn.has(rp.id) ? 'checked' : ''}
            onchange="togglePaidIn('${rp.id}', this.checked)"
            style="accent-color:var(--green);">
          In
        </label>
      </td>
      <td>
        <label class="paid-label">
          <input type="checkbox" ${state.paidOut.has(rp.id) ? 'checked' : ''}
            onchange="togglePaidOut('${rp.id}', this.checked)"
            style="accent-color:var(--gold);">
          Out
        </label>
      </td>
    ` : '';

    rows += `
      <tr>
        <td>
          <span style="font-weight:500">${rp.players.name}</span>
          <span class="tag" style="margin-left:4px;background:${tColor}22;color:${tColor}">${rp.team}</span>
        </td>
        <td>${isWin ? `<span class="tag">$${teamW.toFixed(2)}</span>` : '<span style="color:var(--text-muted)">—</span>'}</td>
        <td>${skinW > 0 ? `<span class="tag">$${skinW.toFixed(2)}</span>` : '<span style="color:var(--text-muted)">—</span>'}</td>
        <td>${cthW  > 0 ? `<span class="tag gold">$${cthW.toFixed(2)}</span>` : '<span style="color:var(--text-muted)">—</span>'}</td>
        <td>${total > 0
          ? `<strong style="color:var(--green)">$${total.toFixed(2)}</strong>`
          : '<span style="color:var(--text-muted)">—</span>'
        }</td>
        ${paidCols}
      </tr>
    `;
  });

  const tbody = document.getElementById('payout-body');
  if (tbody) tbody.innerHTML = rows;
}

// ===== FINALIZE ROUND =====
// Recompute a player's stats purely from finalized app rounds.
//   avg_score     = mean of the most-recent up-to-10 finalized round scores (null if none)
//   rounds_played = total count of finalized rounds the player has a score in
// Single source of truth shared by finalizeRound() and deleteRound() so the two paths
// can never drift apart. Also updates local state.players so the UI reflects it without reload.
async function recalcPlayerStats(playerId) {
  if (!db || !playerId) return;
  const { data } = await db
    .from('round_players')
    .select('score, rounds!inner(date, status)')
    .eq('player_id', playerId)
    .not('score', 'is', null)
    .eq('rounds.status', 'complete');

  // Sort most-recent-first client-side (don't depend on embedded-resource ordering).
  const rows = (data || [])
    .filter(r => r.score !== null && !isNaN(r.score))
    .sort((a, b) => (b.rounds?.date || '').localeCompare(a.rounds?.date || ''));
  const scores = rows.map(r => r.score);
  const last10 = scores.slice(0, 10);
  const avg    = last10.length ? last10.reduce((a, b) => a + b, 0) / last10.length : null;
  const update = {
    rounds_played: scores.length,
    avg_score:     avg == null ? null : parseFloat(avg.toFixed(2)),
  };

  await db.from('players').update(update).eq('id', playerId);
  const p = state.players.find(x => x.id === playerId);
  if (p) Object.assign(p, update);
}

async function finalizeRound() {
  if (!state.currentRound) return;
  const d = calcPayoutData();
  if (!d) { toast('Enter scores before finalizing!'); return; }

  if (!confirm(`Finalize this round? This will save all results and update player averages.`)) return;

  const btn = document.getElementById('finalize-btn');
  if (btn) { btn.textContent = 'Saving…'; btn.disabled = true; }

  if (!db) {
    toast('Round finalized! (local mode — no DB to save to)');
    clearActiveRound();
    showPage('history');
    return;
  }

  // Checked in but never put on a team = didn't play. Drop those rows so they
  // don't show up in history, the results post, or anyone's rounds played.
  const noShows = state.roundPlayers.filter(rp => !rp.team);
  if (noShows.length) {
    await db.from('round_players').delete().in('id', noShows.map(rp => rp.id));
  }
  const played = playingRps();

  // Update round_players with scores, skins, CTH, paid status
  for (const rp of played) {
    const skinsCount = Object.values(state.holeWinners).filter(id => id === rp.id).length;
    const cthCount   = (state.cthWinners.hole2 === rp.id ? 1 : 0)
                     + (state.cthWinners.hole5 === rp.id ? 1 : 0);
    await db.from('round_players').update({
      score:      state.scores[rp.id] !== undefined ? state.scores[rp.id] : null,
      holes_won:  skinsCount,
      cth_winner: cthCount > 0,
      cth_count:  cthCount,
      paid_in:    state.paidIn.has(rp.id),
      paid_out:   state.paidOut.has(rp.id),
    }).eq('id', rp.id);
  }

  // Upsert round_results
  const results = played.map(rp => {
    const isWin  = d.winningTeams.includes(rp.team);
    const teamW  = isWin ? d.perWin : 0;
    const skinW  = (d.skinsPerRp[rp.id] || 0) * d.skinValue;
    const cthW   = (state.cthWinners.hole2 === rp.id ? d.cthHalfPool : 0)
                 + (state.cthWinners.hole5 === rp.id ? d.cthHalfPool : 0);
    return {
      round_id:       state.currentRound.id,
      player_id:      rp.player_id,
      team_winnings:  teamW,
      skin_winnings:  skinW,
      cth_winnings:   cthW,
      total_winnings: teamW + skinW + cthW,
    };
  });

  await db.from('round_results').delete().eq('round_id', state.currentRound.id);
  await db.from('round_results').insert(results);

  // Mark round complete and save team scores BEFORE recalculating stats, so the
  // round just finalized is included by recalcPlayerStats' status='complete' filter.
  await db.from('rounds').update({ status: 'complete', team_scores: state.teamScores, round_state: roundStatePayload() }).eq('id', state.currentRound.id);

  // Recompute each participant's stats purely from their finalized rounds.
  for (const rp of state.roundPlayers) {
    await recalcPlayerStats(rp.player_id);
  }

  // Clear state
  state.currentRoundId  = null;
  state.currentRound    = null;
  state.roundPlayers    = [];
  state.checkedIn       = new Set();
  state.teamAssignments = {};
  state.scores          = {};
  state.teamScores      = {};
  state.holeWinners     = {};
  state.holeScores      = {};
  state.cthWinners      = { hole2: null, hole5: null };
  state.teamNarratives  = {};
  state.teamStoryMeta   = { method: null, pairs: [], overflowTeams: [], adjustedTeams: [] };
  state.paidIn          = new Set();
  state.paidOut         = new Set();
  localStorage.removeItem('whg_round_id');
  localStorage.removeItem('whg_team_scores');

  state.activityData = null;
  state.seasonLedger = null;
  await loadPlayers();
  toast('Round finalized and results saved! 🏆');
  showPage('history');
}

// ===== COPY PAYOUT TEXT =====
function copyPayoutText() {
  const d = calcPayoutData();
  if (!d) { toast('No scores yet to copy.'); return; }

  const r = state.currentRound;
  let text = `⛳ ${r.course} — ${r.date}\n`;
  text += `${d.n} players | Total pot: $${d.totalPot.toFixed(0)}\n\n`;

  // Winning teams
  d.winningTeams.forEach(t => {
    const rps = d.teams[t] || [];
    text += `🏆 Team ${t} wins! Score: ${d.teamScores[t]} | $${d.perWin.toFixed(2)}/player\n`;
    rps.forEach(rp => {
      text += `  ${rp.players.name}: ${state.scores[rp.id] || '—'}\n`;
    });
    text += '\n';
  });

  // All payouts
  text += '💰 Payouts:\n';
  const allRps = Object.values(d.teams).flat();
  allRps.forEach(rp => {
    const isWin = d.winningTeams.includes(rp.team);
    const teamW = isWin ? d.perWin : 0;
    const skinW = (d.skinsPerRp[rp.id] || 0) * d.skinValue;
    const cthW  = (state.cthWinners.hole2 === rp.id ? d.cthHalfPool : 0)
               + (state.cthWinners.hole5 === rp.id ? d.cthHalfPool : 0);
    const total = teamW + skinW + cthW;
    if (total > 0) {
      const parts = [];
      if (teamW > 0) parts.push('team win');
      if (skinW > 0) parts.push(`${d.skinsPerRp[rp.id]} skin${d.skinsPerRp[rp.id] > 1 ? 's' : ''}`);
      if (cthW  > 0) parts.push('CTH');
      text += `  ${rp.players.name}: $${total.toFixed(2)} (${parts.join(' + ')})\n`;
    }
  });

  navigator.clipboard.writeText(text)
    .then(() => toast('Copied to clipboard! 📋'))
    .catch(() => {
      // Fallback: show in prompt
      prompt('Copy this payout summary:', text);
    });
}

// ===== SEASON =====
// Which season the standings show is a setting in the `seasons` table, not the
// calendar: the newest season marked public. A new year's rounds can be played and
// finalized without changing the standings until that season is made public.
const FALLBACK_SEASON = { year: 2026, start: '2026-01-01', end: '2026-12-31' };

function loadSeason() {
  if (!state.season) state.season = fetchSeason();
  return state.season;
}

async function fetchSeason() {
  if (!db) return FALLBACK_SEASON;
  const { data, error } = await db.from('seasons')
    .select('year, starts_on, ends_on').eq('is_public', true)
    .order('year', { ascending: false }).limit(1).maybeSingle();
  if (error || !data) {
    console.error('fetchSeason:', error || 'no public season');
    state.season = null; // allow a retry on the next call
    return FALLBACK_SEASON;
  }
  return { year: data.year, start: data.starts_on, end: data.ends_on };
}

// Per-player standings for the season on show, from its finalized rounds only.
// players.avg_score is a different number: it spans seasons and drives team making.
async function computeSeasonStats() {
  const stats = { totalRounds: 0, lastRoundScores: {}, byPlayer: new Map() };
  if (!db) {
    state.players.forEach(p => stats.byPlayer.set(p.id, { avg: p.avg_score, rounds: p.rounds_played, best: null, offset: 0 }));
    return stats;
  }

  const season = await loadSeason();
  const { data: rounds } = await db.from('rounds')
    .select('id').eq('status', 'complete')
    .gte('date', season.start).lte('date', season.end)
    .order('date', { ascending: false });
  if (!rounds?.length) return stats;
  stats.totalRounds = rounds.length;

  const offsets = new Map(rounds.map((r, i) => [r.id, i])); // 0 = most recent round
  const { data: rps } = await db.from('round_players')
    .select('round_id, player_id, score').in('round_id', rounds.map(r => r.id));

  const rows = new Map();
  (rps || []).forEach(rp => {
    if (!rows.has(rp.player_id)) rows.set(rp.player_id, []);
    rows.get(rp.player_id).push({ offset: offsets.get(rp.round_id), score: rp.score });
  });
  rows.forEach((list, id) => {
    list.sort((a, b) => a.offset - b.offset);
    const scores = list.map(r => r.score).filter(s => s != null);
    const last10 = scores.slice(0, 10);
    stats.byPlayer.set(id, {
      avg:    last10.length ? parseFloat((last10.reduce((a, b) => a + b, 0) / last10.length).toFixed(2)) : null,
      rounds: scores.length,
      best:   scores.length ? Math.min(...scores) : null,
      offset: list[0].offset,
    });
    if (list[0].offset === 0 && list[0].score != null) stats.lastRoundScores[id] = list[0].score;
  });
  return stats;
}

// ===== STATS PAGE =====
const LEADERBOARD_MIN_ROUNDS = 5;

// ===== SEASON SUPERLATIVES =====
async function renderSuperlatives() {
  const grid  = document.getElementById('superlatives-grid');
  const title = document.getElementById('superlatives-title');
  if (!grid) return;

  const season = await loadSeason();
  const year   = season.year;
  if (title) title.textContent = `${year} Leaderboard`;
  if (!db) { grid.innerHTML = ''; return; }

  const { data: yearRounds } = await db.from('rounds')
    .select('id, buyin_per_player').eq('status', 'complete')
    .gte('date', season.start).lte('date', season.end);
  const roundIds = (yearRounds || []).map(r => r.id);
  const buyinByRound = new Map((yearRounds || []).map(r => [r.id, parseFloat(r.buyin_per_player) || 12]));

  if (!roundIds.length) {
    grid.innerHTML = `<p style="font-size:13px;color:var(--text-muted);padding:8px 0;grid-column:1/-1;">No rounds completed yet in ${year}.</p>`;
    return;
  }

  const [
    { data: rpScores },
    { data: results },
    { data: rpSkins },
    { data: rpCtps },
  ] = await Promise.all([
    db.from('round_players').select('score, player_id, players(name)').in('round_id', roundIds).not('score', 'is', null),
    db.from('round_results').select('round_id, player_id, total_winnings, team_winnings, players(name)').in('round_id', roundIds),
    db.from('round_players').select('player_id, holes_won, players(name)').in('round_id', roundIds),
    db.from('round_players').select('player_id, cth_count, players(name)').in('round_id', roundIds),
  ]);

  // Best individual score — sorted ascending (lower = better), grouped by score value
  const allScores = (rpScores || []).map(r => ({ name: r.players?.name, score: r.score })).filter(r => r.score > 0);
  allScores.sort((a, b) => a.score - b.score);
  const bestRoundPodium = buildPodium(allScores, p => p.score, true); // ascending

  // Most money — gross winnings; buy-ins tracked so commish sees net (matches The Bank)
  const moneyMap = {};
  (results || []).forEach(r => {
    if (!moneyMap[r.player_id]) moneyMap[r.player_id] = { name: r.players?.name, total: 0, buyin: 0 };
    moneyMap[r.player_id].total += parseFloat(r.total_winnings || 0);
    moneyMap[r.player_id].buyin += buyinByRound.get(r.round_id) || 12;
  });
  const moneySorted = Object.values(moneyMap).sort((a, b) => b.total - a.total);
  const moneyPodium = buildPodium(moneySorted, p => p.total);

  // Most wins (rounds where team_winnings > 0)
  const winsMap = {};
  (results || []).forEach(r => {
    if (parseFloat(r.team_winnings || 0) > 0) {
      if (!winsMap[r.player_id]) winsMap[r.player_id] = { name: r.players?.name, total: 0 };
      winsMap[r.player_id].total++;
    }
  });
  const winsSorted = Object.values(winsMap).sort((a, b) => b.total - a.total);
  const winsPodium = buildPodium(winsSorted, p => p.total);

  // Most skins
  const skinsMap = {};
  (rpSkins || []).forEach(r => {
    if (!skinsMap[r.player_id]) skinsMap[r.player_id] = { name: r.players?.name, total: 0 };
    skinsMap[r.player_id].total += (r.holes_won || 0);
  });
  const skinsSorted = Object.values(skinsMap).filter(p => p.total > 0).sort((a, b) => b.total - a.total);
  const skinsPodium = buildPodium(skinsSorted, p => p.total);

  // Most CTPs
  const ctpMap = {};
  (rpCtps || []).forEach(r => {
    if (!ctpMap[r.player_id]) ctpMap[r.player_id] = { name: r.players?.name, total: 0 };
    ctpMap[r.player_id].total += (r.cth_count || 0);
  });
  const ctpSorted = Object.values(ctpMap).filter(p => p.total > 0).sort((a, b) => b.total - a.total);
  const ctpPodium = buildPodium(ctpSorted, p => p.total);

  grid.innerHTML = [
    podiumTile('🏌️', 'Best Round',     bestRoundPodium, p => p.score, { winnersOnly: true }),
    podiumTile('💰', 'Most Winnings',  moneyPodium,     p => `$${p.total.toFixed(2)}`,
      { commishNote: p => `Net ${fmtSignedMoney(p.total - p.buyin)}` }),
    podiumTile('🏆', 'Most Wins',      winsPodium,      p => `${p.total} win${p.total !== 1 ? 's' : ''}`),
    podiumTile('🦴', 'Most Skins',     skinsPodium,     p => `${p.total} skin${p.total !== 1 ? 's' : ''}`),
    podiumTile('📍', 'Most CTPs',      ctpPodium,       p => `${p.total} CTP${p.total !== 1 ? 's' : ''}`),
  ].join('');
}

// Groups sorted entries into [{place, names, value}, ...] up to 3 podium positions
function buildPodium(sorted, getVal, ascending = false) {
  const places = [];
  const seen   = new Set();
  for (const item of sorted) {
    const v = getVal(item);
    if (seen.has(v)) continue;
    seen.add(v);
    const tied = sorted.filter(x => getVal(x) === v);
    places.push({ names: tied.map(x => x.name), value: v, raw: tied[0] });
    if (places.length === 3) break;
  }
  return places;
}

function toggleSuperlativeMore(id, btn) {
  const el = document.getElementById(id);
  if (!el) return;
  const hidden = el.style.display === 'none';
  el.style.display = hidden ? '' : 'none';
  btn.textContent  = hidden ? 'Hide ▲' : 'More ▼';
}

function podiumTile(icon, label, places, formatVal, opts = {}) {
  if (!places.length) return `
    <div class="superlative-tile">
      <div class="superlative-icon">${icon}</div>
      <div class="superlative-label">${label}</div>
      <div class="superlative-name" style="color:var(--text-muted);font-weight:400;font-size:13px;">—</div>
    </div>
  `;

  const first     = places[0];
  const firstName = first.names.join(', ');

  const podiumRows = opts.winnersOnly ? '' : places.slice(1).map((p, i) => {
    const num   = i + 2;
    const pname = p.names.join(', ');
    return `
      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:4px;margin-top:5px;">
        <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);flex-shrink:0;">${num}</span>
        <span style="font-size:12px;color:var(--text-muted);flex:1;min-width:0;margin-left:4px;line-height:1.4;">${pname}</span>
        <span style="font-family:'DM Mono',monospace;font-size:11px;color:var(--gold);flex-shrink:0;text-align:right;">${formatVal(p.raw)}${opts.commishNote ? `<span class="commish-only" style="font-size:10px;color:var(--text-muted);">${opts.commishNote(p.raw)}</span>` : ''}</span>
      </div>
    `;
  }).join('');

  const moreId = `sup-more-${label.replace(/[^a-z]/gi, '-').toLowerCase()}`;
  const moreSection = podiumRows ? `
    <div style="border-top:1px solid var(--border);margin-top:10px;padding-top:6px;">
      <button onclick="toggleSuperlativeMore('${moreId}', this)"
        style="background:none;border:none;padding:0;font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);cursor:pointer;letter-spacing:0.5px;">
        More ▼
      </button>
      <div id="${moreId}" style="display:none;">${podiumRows}</div>
    </div>
  ` : '';

  return `
    <div class="superlative-tile">
      <div class="superlative-icon">${icon}</div>
      <div class="superlative-label">${label}</div>
      <div class="superlative-name">${firstName}</div>
      <div class="superlative-value">${formatVal(first.raw)}</div>
      ${opts.commishNote ? `<div class="commish-only" style="font-family:'DM Mono',monospace;font-size:11px;color:var(--text-muted);margin-top:2px;">${opts.commishNote(first.raw)}</div>` : ''}
      ${moreSection}
    </div>
  `;
}

// ===== SEASON LEDGER (shared by The Bank + Trophy Case) =====
// Loads every payout-tracked complete round for the season on show and builds a
// chronological, per-player record so streak badges and bankroll trends can be
// computed without re-querying. Cached as a promise on state (dedupes concurrent
// callers); invalidated wherever activityData is reset (finalize / delete round).
function loadSeasonLedger() {
  if (!state.seasonLedger) state.seasonLedger = buildSeasonLedger();
  return state.seasonLedger;
}

async function buildSeasonLedger() {
  const season = await loadSeason();
  const year   = season.year;
  const empty = { year, roundIds: [], roundMeta: new Map(), byPlayer: new Map() };
  try {
    if (!db) return empty;

    const { data: rounds } = await db.from('rounds')
      .select('id, date, buyin_per_player')
      .eq('status', 'complete').gte('date', season.start).lte('date', season.end)
      .order('date', { ascending: true });
    if (!rounds || !rounds.length) return empty;

    const roundMeta = new Map();
    rounds.forEach((r, i) => roundMeta.set(r.id, {
      date:  r.date,
      buyin: parseFloat(r.buyin_per_player) || 12,
      idx:   i,
    }));
    const roundIds = rounds.map(r => r.id);

    const [{ data: results }, { data: rps }] = await Promise.all([
      db.from('round_results')
        .select('player_id, round_id, total_winnings, team_winnings, skin_winnings, cth_winnings, players(name)')
        .in('round_id', roundIds),
      db.from('round_players')
        .select('player_id, round_id, score, team, holes_won, cth_count, players(name)')
        .in('round_id', roundIds),
    ]);

    // Index round_players by player+round so we can join the extra per-round
    // fields (score, skins, CTPs) onto each results row.
    const rpMap = new Map();
    (rps || []).forEach(rp => rpMap.set(`${rp.player_id}|${rp.round_id}`, rp));

    // The money game is "tracked" only for rounds that produced round_results
    // (payouts started March 2026). Building from results means net P/L and the
    // badges reflect only the recorded money game — older score-only rounds are
    // ignored, which keeps the numbers reconciled with the Season Awards tiles.
    const byPlayer = new Map();
    (results || []).forEach(res => {
      const meta = roundMeta.get(res.round_id);
      if (!meta) return;
      const rp = rpMap.get(`${res.player_id}|${res.round_id}`) || {};
      let p = byPlayer.get(res.player_id);
      if (!p) {
        p = { name: res.players?.name || rp.players?.name || 'Unknown', rounds: [] };
        byPlayer.set(res.player_id, p);
      }
      p.rounds.push({
        round_id:  res.round_id,
        date:      meta.date,
        idx:       meta.idx,
        buyin:     meta.buyin,
        total:     parseFloat(res.total_winnings || 0),
        team_win:  parseFloat(res.team_winnings || 0),
        score:     (rp.score != null ? rp.score : null),
        team:      rp.team || null,
        holes_won: rp.holes_won || 0,
        cth_count: rp.cth_count || 0,
      });
    });

    // Chronological order (oldest → newest) for streaks / cumulative bankroll.
    byPlayer.forEach(p => p.rounds.sort((a, b) => a.idx - b.idx));

    return { year, roundIds, roundMeta, byPlayer };
  } catch (e) {
    console.error('buildSeasonLedger failed:', e);
    state.seasonLedger = null; // allow a retry on the next call
    return empty;
  }
}

// ===== THE BANK (season money race) =====
function computeBank(ledger) {
  const players = [];
  ledger.byPlayer.forEach((p, id) => {
    let totalWinnings = 0, totalBuyIn = 0, cum = 0, biggest = null;
    const series = [];
    p.rounds.forEach(r => {
      totalWinnings += r.total;
      totalBuyIn    += r.buyin;
      cum += (r.total - r.buyin);
      series.push({ date: r.date, cum });
      if (!biggest || r.total > biggest.total) biggest = { total: r.total, date: r.date };
    });
    players.push({
      id, name: p.name,
      rounds: p.rounds.length,
      totalWinnings, totalBuyIn,
      net: totalWinnings - totalBuyIn,
      biggest, series,
    });
  });
  players.sort((a, b) => b.net - a.net);
  return players;
}

// Inline SVG sparkline of cumulative net over time — no charting library.
// Scaling mirrors buildBarRows' min/max-to-range approach, emitted as coords.
function bankrollSparkline(series, opts = {}) {
  const w = opts.w || 120, h = opts.h || 28, pad = 3;
  if (!series || !series.length) return '';
  const vals  = series.map(s => s.cum);
  const lo    = Math.min(0, ...vals);   // always include the $0 baseline
  const hi    = Math.max(0, ...vals);
  const range = (hi - lo) || 1;
  const n     = series.length;
  const x = i => n === 1 ? w / 2 : pad + (i / (n - 1)) * (w - 2 * pad);
  const y = v => h - pad - ((v - lo) / range) * (h - 2 * pad);
  const last   = vals[n - 1];
  const stroke = last >= 0 ? '#4a8c5c' : '#b94040';
  const zeroY  = y(0).toFixed(1);
  const pts    = series.map((s, i) => `${x(i).toFixed(1)},${y(s.cum).toFixed(1)}`).join(' ');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block;overflow:visible;">
    <line x1="${pad}" y1="${zeroY}" x2="${w - pad}" y2="${zeroY}" stroke="#e2dccf" stroke-width="1" stroke-dasharray="2 2"/>
    <polyline points="${pts}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${x(n - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="2.3" fill="${stroke}"/>
  </svg>`;
}

const fmtSignedMoney = n => `${n < 0 ? '−' : '+'}$${Math.abs(n).toFixed(2)}`;

async function renderBank() {
  const el = document.getElementById('bank-content');
  if (!el) return;
  if (!db) {
    el.innerHTML = '<p style="font-size:13px;color:var(--text-muted);">Connect Supabase to see the money race.</p>';
    return;
  }

  const ledger  = await loadSeasonLedger();
  const players = computeBank(ledger).filter(p => p.rounds > 0);
  if (!players.length) {
    el.innerHTML = `<p style="font-size:13px;color:var(--text-muted);padding:8px 0;">No payouts recorded yet in ${ledger.year}.</p>`;
    return;
  }

  const maxAbs = Math.max(...players.map(p => Math.abs(p.net))) || 1;

  // League-wide biggest single-round haul.
  let topHaul = null;
  players.forEach(p => {
    if (p.biggest && p.biggest.total > 0 && (!topHaul || p.biggest.total > topHaul.total)) {
      topHaul = { name: p.name, ...p.biggest };
    }
  });
  const haulHtml = topHaul ? `
    <div style="background:var(--green);border-radius:10px;padding:12px 16px;margin-bottom:16px;border:1px solid var(--gold);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
      <div style="font-family:'DM Mono',monospace;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--gold);">💰 Biggest Haul</div>
      <div style="font-family:'Playfair Display',serif;font-size:16px;font-weight:700;color:var(--gold-light);">${topHaul.name} · $${topHaul.total.toFixed(2)}</div>
    </div>` : '';

  const row = (p, rank) => {
    const col = p.net >= 0 ? '#4a8c5c' : '#b94040';
    const pct = Math.max(4, (Math.abs(p.net) / maxAbs) * 100);
    return `
      <div class="stat-bar-row" onclick="showPlayerModal('${p.id}')">
        <div class="stat-rank">${rank}</div>
        <div class="stat-name" title="${p.name}">${p.name}</div>
        <div class="stat-rounds">${p.rounds}r</div>
        <div class="stat-bar-wrap"><div class="stat-bar-bg">
          <div class="stat-bar-fill" style="width:${pct}%;background:${col}"></div>
        </div></div>
        <div class="stat-avg" style="color:${col};width:64px;">${fmtSignedMoney(p.net)}</div>
      </div>`;
  };

  el.innerHTML = haulHtml + players.map((p, i) => row(p, i + 1)).join('');
}

// ===== THE TROPHY CASE (achievements) =====
// Longest run of consecutive wins anywhere in a player's season.
function longestWinStreak(rounds) {
  let run = 0, best = 0;
  rounds.forEach(r => { if (r.team_win > 0) { run++; best = Math.max(best, run); } else run = 0; });
  return best;
}
// Trailing consecutive wins ending on the most recent round (an *active* streak).
function currentWinStreak(rounds) {
  let streak = 0;
  for (let i = rounds.length - 1; i >= 0; i--) {
    if (rounds[i].team_win > 0) streak++; else break;
  }
  return streak;
}

// Returns Map<player_id, Badge[]> computed purely from the season ledger.
function computeBadges(ledger) {
  const map = new Map();
  const add = (id, badge) => { (map.get(id) || map.set(id, []).get(id)).push(badge); };

  let maxRounds = 0;
  ledger.byPlayer.forEach(p => { if (p.rounds.length > maxRounds) maxRounds = p.rounds.length; });

  let bestComeback = null; // { id, delta, score }
  ledger.byPlayer.forEach((p, id) => {
    const rounds = p.rounds; // chronological
    let totalWinnings = 0, bestSkins = 0, hadPinSeeker = false;
    let runSum = 0, runCount = 0;
    rounds.forEach(r => {
      totalWinnings += r.total;
      if (r.holes_won > bestSkins) bestSkins = r.holes_won;
      if (r.cth_count >= 2) hadPinSeeker = true;
      if (r.score != null) {
        if (runCount > 0) {
          const delta = (runSum / runCount) - r.score; // prior avg − this score
          if (delta > 0 && (!bestComeback || delta > bestComeback.delta)) {
            bestComeback = { id, delta, score: r.score };
          }
        }
        runSum += r.score; runCount++;
      }
    });

    const streak = longestWinStreak(rounds);
    if (streak >= 3)   add(id, { id: 'onfire',   icon: '🔥',  label: 'On Fire',       desc: `Won ${streak} rounds in a row` });
    if (bestSkins >= 4) add(id, { id: 'skins',    icon: '🦴',  label: 'Skins Machine', desc: `${bestSkins} skins in one round` });
    if (hadPinSeeker)   add(id, { id: 'pin',      icon: '📍',  label: 'Pin Seeker',    desc: 'Both CTPs in one day' });
    if (rounds.length >= 3 && totalWinnings === 0)
      add(id, { id: 'bankrupt', icon: '💸', label: 'Bankrupt', desc: 'Paid in all year, won nothing' });
    if (maxRounds >= 1 && rounds.length === maxRounds)
      add(id, { id: 'ironman', icon: '🏋️', label: 'Iron Man', desc: `Played ${rounds.length} rounds` });
  });

  if (bestComeback)
    add(bestComeback.id, { id: 'comeback', icon: '🚀', label: 'Comeback Kid', desc: `Beat avg by ${bestComeback.delta.toFixed(1)} strokes` });

  return map;
}

async function renderWhosHot() {
  const grid = document.getElementById('whoshot-grid');
  if (!grid) return;
  if (!db) {
    grid.innerHTML = '<p style="font-size:13px;color:var(--text-muted);grid-column:1/-1;">Connect Supabase to see who\'s hot.</p>';
    return;
  }

  const ledger = await loadSeasonLedger();
  const badges = computeBadges(ledger);

  // Active win streaks first (most recent round was a win, 2+ in a row).
  const hot = [];
  ledger.byPlayer.forEach((p, id) => {
    const streak = currentWinStreak(p.rounds);
    if (streak >= 2) hot.push({ id, name: p.name, icon: '🔥', label: 'On Fire', value: `Won last ${streak}`, sort: streak });
  });
  hot.sort((a, b) => b.sort - a.sort);

  // Backfill with notable badge-holders so the shelf isn't bare on a quiet week.
  if (hot.length < 5) {
    const seen = new Set(hot.map(h => h.id));
    const priority = ['skins', 'pin', 'comeback', 'ironman'];
    badges.forEach((arr, id) => {
      if (seen.has(id)) return;
      const b = arr.filter(x => priority.includes(x.id))
                   .sort((x, y) => priority.indexOf(x.id) - priority.indexOf(y.id))[0];
      if (b) hot.push({ id, name: ledger.byPlayer.get(id)?.name || '', icon: b.icon, label: b.label, value: b.desc, sort: -1 });
    });
  }

  if (!hot.length) {
    grid.innerHTML = `<p style="font-size:13px;color:var(--text-muted);grid-column:1/-1;padding:8px 0;">No hot streaks yet — play a round to heat up. 🧊</p>`;
    return;
  }

  grid.innerHTML = hot.slice(0, 5).map(h => `
    <div class="superlative-tile" style="cursor:pointer;" onclick="showPlayerModal('${h.id}')">
      <div class="superlative-icon">${h.icon}</div>
      <div class="superlative-label">${h.label}</div>
      <div class="superlative-name">${h.name}</div>
      <div class="superlative-value">${h.value}</div>
    </div>
  `).join('');
}

// Fills the Trophy Case + Bankroll sections inside the player modal.
async function renderPlayerExtras(playerId) {
  const tc = document.getElementById('modal-trophy-case');
  const bk = document.getElementById('modal-bankroll');
  if (!tc || !bk) return;
  if (!db) { tc.innerHTML = ''; bk.innerHTML = ''; return; }
  tc.innerHTML = '<div class="loading">Loading…</div>';
  bk.innerHTML = '';

  const ledger    = await loadSeasonLedger();
  const allBadges = computeBadges(ledger).get(playerId) || [];
  // Bankrupt is money-status info — keep it (and the Bankroll line) commish-only.
  const badges    = state.isCommish ? allBadges : allBadges.filter(b => b.id !== 'bankrupt');
  const bank      = state.isCommish ? computeBank(ledger).find(p => p.id === playerId) : null;

  tc.innerHTML = badges.length
    ? `<div style="display:flex;flex-wrap:wrap;gap:8px;">` + badges.map(b => `
        <div title="${b.desc}" style="display:flex;align-items:center;gap:7px;background:var(--warm-white);border:1px solid var(--border);border-radius:20px;padding:6px 12px;">
          <span style="font-size:16px;line-height:1;">${b.icon}</span>
          <span style="font-family:'DM Mono',monospace;font-size:11px;letter-spacing:0.5px;color:var(--green);">${b.label}</span>
        </div>`).join('') + `</div>`
    : `<p style="color:var(--text-muted);font-size:13px;margin:0;">No badges yet this season.</p>`;

  if (bank && bank.rounds > 0) {
    const col = bank.net >= 0 ? '#4a8c5c' : '#b94040';
    bk.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <div>
          <div style="font-family:'Playfair Display',serif;font-size:22px;font-weight:700;color:${col};">${fmtSignedMoney(bank.net)}</div>
          <div style="font-family:'DM Mono',monospace;font-size:10px;letter-spacing:0.5px;color:var(--text-muted);text-transform:uppercase;">
            Net · $${bank.totalWinnings.toFixed(2)} won − $${bank.totalBuyIn.toFixed(2)} in
          </div>
        </div>
        <div>${bankrollSparkline(bank.series, { w: 130, h: 34 })}</div>
      </div>`;
  } else {
    bk.innerHTML = `<p style="color:var(--text-muted);font-size:13px;margin:0;">No money rounds tracked yet this season.</p>`;
  }
}

async function renderLastRoundCallout() {
  const el = document.getElementById('upcoming-callout');
  if (!el || !db) return;

  const { data: round } = await db
    .from('rounds')
    .select('id, date, course, team_scores')
    .eq('status', 'complete')
    .order('date', { ascending: false })
    .limit(1)
    .single();

  if (!round) { el.style.display = 'none'; return; }

  // Fetch winners (players with team_winnings > 0)
  const { data: winners } = await db
    .from('round_results')
    .select('team_winnings, players(name)')
    .eq('round_id', round.id)
    .gt('team_winnings', 0);

  const dateObj  = new Date(round.date + 'T12:00:00');
  const weekday  = dateObj.toLocaleDateString('en-US', { weekday: 'long' });
  const dateLong = dateObj.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });

  // Winning team letter + score
  const scores   = round.team_scores || {};
  const minScore = Object.values(scores).length ? Math.min(...Object.values(scores)) : null;
  const winTeams = minScore !== null
    ? Object.entries(scores).filter(([, s]) => s === minScore).map(([t]) => t)
    : [];
  const scoreDisplay = minScore !== null
    ? (minScore > 0 ? `+${minScore}` : `${minScore}`)
    : '';
  const winnerNames = (winners || []).map(w => w.players?.name).filter(Boolean);

  el.style.display = '';
  el.innerHTML = `
    <div style="
      background:var(--green);border-radius:12px;padding:20px 24px;margin-bottom:20px;
      border:2px solid var(--gold);display:flex;align-items:center;
      justify-content:space-between;gap:16px;flex-wrap:wrap;
    ">
      <div>
        <div style="font-family:'DM Mono',monospace;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:var(--gold);margin-bottom:6px;">
          ⛳ Last Round
        </div>
        <div style="font-family:'Playfair Display',serif;font-size:22px;font-weight:700;color:var(--gold-light);line-height:1.2;">
          ${weekday}, ${dateLong}
        </div>
        <div style="font-family:'DM Mono',monospace;font-size:13px;color:var(--cream);opacity:0.85;margin-top:4px;">
          ${round.course}${winTeams.length ? ` · Team ${winTeams.join(' & ')} wins${scoreDisplay ? ' · ' + scoreDisplay : ''}` : ''}
        </div>
        ${winnerNames.length ? `
          <div style="font-family:'DM Sans',sans-serif;font-size:12px;color:var(--gold-light);opacity:0.9;margin-top:4px;">
            ${winnerNames.join(' · ')}
          </div>` : ''}
      </div>
      <button onclick="openLastRound('${round.id}')"
        style="background:var(--gold);color:var(--green);border:none;border-radius:8px;padding:10px 18px;font-family:'DM Mono',monospace;font-size:12px;font-weight:500;letter-spacing:0.5px;cursor:pointer;white-space:nowrap;flex-shrink:0;">
        See Results →
      </button>
    </div>
  `;
}

// ===== NEXT ROUND (public) =====
// The open round that's coming up: date, 9 AM tee time, lead commish, and who's
// RSVP'd. "In" is A–Z like the RSVP card; the waitlist stays in queue order.
const TEE_TIME = '9:00 AM';

async function renderNextRoundCallout() {
  const el = document.getElementById('next-round-callout');
  if (!el || !db) return;

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const { data: round } = await db.from('rounds')
    .select('id, date, course, max_players, lead_commish:players!lead_commish_id(name, venmo)')
    .in('status', ['setup', 'in_progress'])
    .gte('date', today)
    .order('date', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (!round) { el.style.display = 'none'; el.innerHTML = ''; return; }

  const { data: rsvps } = await db.from('rsvps')
    .select('name, waitlisted, created_at')
    .eq('round_id', round.id)
    .order('created_at');

  const ins  = (rsvps || []).filter(r => !r.waitlisted).sort((a, b) => a.name.localeCompare(b.name));
  const wait = (rsvps || []).filter(r => r.waitlisted);
  const cap  = round.max_players;

  const dateObj  = new Date(round.date + 'T12:00:00');
  const weekday  = dateObj.toLocaleDateString('en-US', { weekday: 'long' });
  const dateLong = dateObj.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
  const commish  = round.lead_commish?.name;

  const chip = name => `<span style="display:inline-block;background:var(--warm-white);border:1px solid var(--border);border-radius:999px;padding:3px 10px;font-size:13px;margin:0 6px 6px 0;">${escHtml(name)}</span>`;
  const label = text => `<div style="font-family:'DM Mono',monospace;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--text-muted);margin:14px 0 8px;">${text}</div>`;

  el.style.display = '';
  el.innerHTML = `
    <div class="card" style="border:2px solid var(--gold);">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;">
        <div>
          <div style="font-family:'DM Mono',monospace;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:var(--gold);margin-bottom:6px;">
            🗓️ Next Round
          </div>
          <div style="font-family:'Playfair Display',serif;font-size:22px;font-weight:700;color:var(--green);line-height:1.2;">
            ${weekday}, ${dateLong}
          </div>
          <div style="font-family:'DM Mono',monospace;font-size:13px;color:var(--text);margin-top:4px;">
            ${TEE_TIME} tee time · ${escHtml(round.course || 'Whitehaven')}
          </div>
          <div style="font-size:13px;color:var(--text-muted);margin-top:4px;">Commish: <strong style="color:var(--text);">${commish ? escHtml(commish) : 'TBD'}</strong>${venmoHandle(round.lead_commish?.venmo) ? ` · pay on Venmo <a href="https://venmo.com/u/${encodeURIComponent(venmoHandle(round.lead_commish.venmo))}" target="_blank" rel="noopener" style="color:var(--green);font-family:'DM Mono',monospace;">@${escHtml(venmoHandle(round.lead_commish.venmo))}</a>` : ''}</div>
        </div>
        <div style="background:var(--green);color:var(--gold-light);border-radius:8px;padding:10px 18px;font-family:'DM Mono',monospace;font-size:12px;letter-spacing:0.5px;white-space:nowrap;">
          RSVP on the GroupMe
        </div>
      </div>
      ${label(`In · ${ins.length}${cap ? `/${cap}` : ''}${cap && ins.length >= cap ? ' · full' : ''}`)}
      ${ins.length
        ? `<div>${ins.map(r => chip(r.name)).join('')}</div>`
        : `<div style="font-size:13px;color:var(--text-muted);">Nobody's in yet. Be the first.</div>`}
      ${wait.length ? `${label(`⏳ Waitlist · ${wait.length}`)}<div>${wait.map((r, i) => chip(`${i + 1}. ${r.name}`)).join('')}</div>` : ''}
    </div>
  `;
}

function openLastRound(roundId) {
  _pendingRoundOpen = roundId;
  showPage('history');
}

function computeRankChanges(players, lastRoundScores) {
  const qualified = players
    .filter(p => (p.rounds_played || 0) >= LEADERBOARD_MIN_ROUNDS)
    .sort((a, b) => (parseFloat(a.avg_score) || 99) - (parseFloat(b.avg_score) || 99));

  const currentRanks = {};
  qualified.forEach((p, i) => { currentRanks[p.id] = i + 1; });

  const preRound = qualified
    .map(p => {
      const lastScore = lastRoundScores[p.id];
      if (lastScore === undefined) return { id: p.id, avg: parseFloat(p.avg_score) || 99 };
      const rounds = p.rounds_played || 0;
      if (rounds <= 1 || rounds - 1 < LEADERBOARD_MIN_ROUNDS) return null;
      // avg_score is the mean of the last min(rounds,10) finalized rounds. Back out the
      // most recent round over that same window. Exact for ≤10 rounds; for >10 it ignores
      // the older score that re-enters the window — fine for the cosmetic rank arrow.
      const w = Math.min(rounds, 10);
      const preAvg = (parseFloat(p.avg_score) * w - lastScore) / (w - 1);
      return { id: p.id, avg: preAvg };
    })
    .filter(Boolean)
    .sort((a, b) => a.avg - b.avg);

  const preRanks = {};
  preRound.forEach((p, i) => { preRanks[p.id] = i + 1; });

  const changes = {};
  Object.keys(lastRoundScores).forEach(pid => {
    if (currentRanks[pid] !== undefined && preRanks[pid] !== undefined) {
      changes[pid] = preRanks[pid] - currentRanks[pid];
    }
  });
  return changes;
}

// The roster with each player's season average and round count swapped in.
// Only players with a round this season; nobody else has standings to show.
function seasonPlayers() {
  const byPlayer = state.seasonStats?.byPlayer || new Map();
  return state.players.filter(p => byPlayer.has(p.id)).map(p => {
    const s = byPlayer.get(p.id);
    return { ...p, avg_score: s.avg, rounds_played: s.rounds };
  })
    // Name order first, so tied averages always rank the same way.
    .sort((x, y) => x.name.localeCompare(y.name));
}

async function renderStats(filter) {
  const list = document.getElementById('stats-list');
  if (!list) return;

  if (filter == null) {
    const [, seasonStats] = await Promise.all([loadPlayers(), computeSeasonStats()]);
    state.seasonStats = seasonStats;
    state.rankChanges = computeRankChanges(seasonPlayers(), seasonStats.lastRoundScores);
    renderNextRoundCallout(); // fire async, don't await
    renderLastRoundCallout(); // fire async, don't await
    renderSuperlatives();     // fire async, don't await — loads independently
    renderWhosHot();          // Trophy Case shelf (public) — loads from season ledger
    if (state.isCommish) renderBank(); // The Bank — commish-only team-balancing aid
  }

  const totalTrackedRounds = state.seasonStats?.totalRounds || 0;
  const lastPlayed = id => state.seasonStats?.byPlayer.get(id)?.offset; // rounds ago
  const useActivityFilter = totalTrackedRounds >= 8;

  function isActivePlayer(p) {
    if (!useActivityFilter) return true;
    const offset = lastPlayed(p.id);
    return offset !== undefined && offset <= 7;
  }

  const f = (filter || '').toLowerCase();
  const all = seasonPlayers()
    .filter(p => !f || p.name.toLowerCase().includes(f))
    .sort((a, b) => (parseFloat(a.avg_score) || 99) - (parseFloat(b.avg_score) || 99));

  // Active section players
  const activeAll    = all.filter(isActivePlayer);
  const qualified    = activeAll.filter(p => (p.rounds_played || 0) >= LEADERBOARD_MIN_ROUNDS);
  const pending      = activeAll.filter(p => (p.rounds_played || 0) <  LEADERBOARD_MIN_ROUNDS);

  // Inactive section players (only when filter is active and threshold < 25)
  const showInactiveSection = useActivityFilter && totalTrackedRounds < 25;
  const inactiveAll = showInactiveSection
    ? all.filter(p => {
        const offset = lastPlayed(p.id);
        return offset === undefined || offset > 7;
      })
    : [];

  if (!all.length) {
    list.innerHTML = `<div class="empty-state"><p>${f ? 'No players found.' : 'No rounds in this season yet.'}</p></div>`;
    return;
  }

  const scoreColor = avg =>
    avg < 37 ? '#2d5a40' : avg < 40 ? '#4a8c5c' : avg < 43 ? '#c9a84c' : '#b94040';

  const rankChanges = state.rankChanges || {};

  function buildBarRows(players, startRank, suffixFn) {
    if (!players.length) return '';
    const scores = players.map(p => parseFloat(p.avg_score) || 40);
    const minAvg = Math.min(...scores);
    const maxAvg = Math.max(...scores);
    const range  = maxAvg - minAvg || 1;
    return players.map((p, i) => {
      const avg = parseFloat(p.avg_score) || 0;
      const pct = Math.max(4, ((avg - minAvg) / range) * 100);
      const col = scoreColor(avg);
      const rank = startRank !== null ? `${startRank + i}` : '—';
      const delta = rankChanges[p.id];
      const indicator = delta > 0
        ? `<span style="font-size:9px;color:#4a8c5c;line-height:1;">▲</span>`
        : delta < 0
        ? `<span style="font-size:9px;color:#b94040;line-height:1;">▼</span>`
        : '';
      const roundsSuffix = suffixFn ? suffixFn(p) : '';
      const roundsStyle = roundsSuffix ? 'width:auto;white-space:nowrap;' : '';
      return `
        <div class="stat-bar-row" onclick="showPlayerModal('${p.id}')">
          <div class="stat-rank">${rank}</div>
          <div style="width:10px;flex-shrink:0;text-align:center;">${indicator}</div>
          <div class="stat-name" title="${p.name}">${p.name}</div>
          <div class="stat-rounds" style="${roundsStyle}">${p.rounds_played || 0}r${roundsSuffix}</div>
          <div class="stat-bar-wrap">
            <div class="stat-bar-bg">
              <div class="stat-bar-fill" style="width:${pct}%;background:${col}"></div>
            </div>
          </div>
          <div class="stat-avg" style="color:${col}">${avg ? avg.toFixed(1) : '—'}</div>
        </div>
      `;
    }).join('');
  }

  let html = buildBarRows(qualified, 1);

  if (pending.length) {
    html += `
      <div style="margin-top:28px;margin-bottom:10px;display:flex;align-items:center;gap:10px;">
        <div class="section-label" style="margin:0;">Needs ${LEADERBOARD_MIN_ROUNDS}+ rounds to rank</div>
        <div style="flex:1;height:1px;background:var(--border);"></div>
        <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);">${pending.length} player${pending.length > 1 ? 's' : ''}</span>
      </div>
      <div style="opacity:0.65;">
        ${buildBarRows(pending, null)}
      </div>
    `;
  }

  if (showInactiveSection && inactiveAll.length > 0) {
    // Auto-expand if search matched inactive players
    const forceExpand = !!f && inactiveAll.length > 0;
    const expanded = forceExpand || statsInactiveExpanded;
    const inactiveSuffix = p => {
      const offset = lastPlayed(p.id);
      return offset === undefined ? ' · last played: never' : ` · last played ${offset} rounds ago`;
    };
    html += `
      <div style="margin-top:28px;margin-bottom:4px;display:flex;align-items:center;gap:10px;cursor:pointer;" onclick="toggleStatsInactive()">
        <div class="section-label" style="margin:0;">Inactive Players</div>
        <div style="flex:1;height:1px;background:var(--border);"></div>
        <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);">${inactiveAll.length} player${inactiveAll.length > 1 ? 's' : ''} · ${expanded ? 'hide ▲' : 'expand ▼'}</span>
      </div>
      <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);margin-bottom:${expanded ? '10px' : '0'};">
        Hasn't played in the last 8 rounds
      </div>
    `;
    if (expanded) {
      html += `<div style="opacity:0.65;">${buildBarRows(inactiveAll, null, inactiveSuffix)}</div>`;
    }
  }

  list.innerHTML = html;

  // Dynamic footer — the activity-rule sentence only appears once that rule is
  // actually enforced (8+ tracked rounds), and switches to "hidden" wording at 25+.
  const footerEl = document.getElementById('stats-footer');
  if (footerEl) {
    const base = 'Averages are the mean of each player’s last 10 finalized rounds. Players need 5+ tracked rounds to be ranked.';
    const tail = 'Player stats tracked from 1/1/2025; round-specific stats (skins, CTH, payouts) tracked from March 2026.';
    let activityNote = '';
    if (totalTrackedRounds >= 25) {
      activityNote = ' Players are hidden if they haven\'t played in the last 8 rounds.';
    } else if (totalTrackedRounds >= 8) {
      activityNote = ' Players must have played in at least 1 of the last 8 rounds to appear in the main leaderboard.';
    }
    footerEl.textContent = `${base}${activityNote} ${tail}`;
  }
}

function toggleStatsInactive() {
  statsInactiveExpanded = !statsInactiveExpanded;
  renderStats(document.getElementById('stats-search')?.value || '');
}

function filterStats(val) {
  renderStats(val);
}

// ===== PLAYER MODAL =====
async function showPlayerModal(playerId) {
  const player = state.players.find(p => p.id === playerId);
  if (!player) return;

  const stats  = state.seasonStats?.byPlayer.get(playerId);
  const avg    = parseFloat(stats?.avg) || 0;
  document.getElementById('modal-player-name').textContent   = player.name;
  document.getElementById('modal-player-avg').textContent    = avg ? avg.toFixed(1) : '—';
  document.getElementById('modal-player-rounds').textContent = stats?.rounds || 0;
  document.getElementById('modal-player-best').textContent   = stats?.best ?? '—';
  document.getElementById('modal-history-list').innerHTML    = '<div class="loading">Loading…</div>';
  document.getElementById('player-modal').classList.add('open');
  renderPlayerExtras(playerId); // Trophy Case + Bankroll — fire async, fills its own nodes

  if (!db) {
    document.getElementById('modal-history-list').innerHTML =
      '<p style="color:var(--text-muted);font-size:13px;">Connect Supabase to see round history.</p>';
    return;
  }

  const season = await loadSeason();
  const { data } = await db
    .from('round_players')
    .select('score, team, round_id, rounds!inner(date, course, status)')
    .eq('player_id', playerId)
    .eq('rounds.status', 'complete')
    .gte('rounds.date', season.start).lte('rounds.date', season.end)
    .not('score', 'is', null);

  if (!data?.length) {
    document.getElementById('modal-history-list').innerHTML =
      '<p style="color:var(--text-muted);font-size:13px;">No completed rounds yet.</p>';
    return;
  }

  // Most recent first (this season's finalized rounds — matches the leaderboard average)
  const sorted = data
    .sort((a, b) => (b.rounds?.date || '').localeCompare(a.rounds?.date || ''));

  const col = s => s < 37 ? '#2d5a40' : s < 40 ? '#4a8c5c' : s < 43 ? '#c9a84c' : '#b94040';

  document.getElementById('modal-history-list').innerHTML = sorted.map(rp => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:9px 0;border-bottom:1px solid #f0ece4;">
      <div>
        <div style="font-size:13px;font-weight:500;">${rp.rounds?.date || 'Unknown'}</div>
        <div style="font-size:11px;color:var(--text-muted);font-family:'DM Mono',monospace;">
          ${rp.rounds?.course || ''} · Team ${rp.team || '?'}
        </div>
      </div>
      <div style="font-family:'DM Mono',monospace;font-size:17px;font-weight:500;color:${col(rp.score)}">
        ${rp.score}
      </div>
    </div>
  `).join('');
}

function closePlayerModal() {
  document.getElementById('player-modal').classList.remove('open');
}

// Close modals on overlay click
document.addEventListener('click', e => {
  if (e.target.id === 'player-modal')  closePlayerModal();
  if (e.target.id === 'commish-modal') closeCommishModal();
});

// ===== HISTORY PAGE =====
// ===== PLAYER ADMIN =====
async function addNewPlayer() {
  const input = document.getElementById('new-player-name');
  const name  = (input?.value || '').trim();
  if (!name) { toast('Enter a player name.'); return; }
  if (!db)   { toast('No DB connected.'); return; }

  const { data, error } = await db.from('players')
    .insert({ name, avg_score: null, rounds_played: 0, active: true })
    .select().single();

  if (error) { toast('Error: ' + error.message); return; }

  input.value = '';
  state.players.push(data);
  state.players.sort((a, b) => (parseFloat(a.avg_score) || 99) - (parseFloat(b.avg_score) || 99));
  toast(`${name} added!`);
  renderPlayersAdmin();
}

// One-time / on-demand correction: recompute every player's stats from their finalized
// rounds. Replaces legacy spreadsheet seed values with app-tracked averages.
async function recalcAllStats() {
  if (!db) { toast('No DB connected.'); return; }
  if (!confirm('Recalculate every player\'s average and round count from finalized rounds?')) return;

  const btn = document.getElementById('recalc-all-btn');
  if (btn) { btn.textContent = 'Recalculating…'; btn.disabled = true; }

  const { data: players } = await db.from('players').select('id');
  for (const p of (players || [])) {
    await recalcPlayerStats(p.id);
  }

  await loadPlayers();
  if (btn) { btn.textContent = 'Recalculate all stats'; btn.disabled = false; }
  toast(`Recalculated stats for ${(players || []).length} players.`);
  renderPlayersAdmin();
}

async function togglePlayerActive(playerId, active) {
  if (!db) return;
  const { error } = await db.from('players').update({ active }).eq('id', playerId);
  if (error) { toast('Error: ' + error.message); return; }
  const p = state.players.find(p => p.id === playerId);
  if (p) p.active = active;
  toast(active ? 'Player reactivated.' : 'Player set to inactive.');
  renderPlayersAdmin();
}

// Players tab groups: Recent (played in the last 8 rounds), Other (on the roster but
// not recent), Deactivated. Alphabetical within each; the last two collapse like the
// Teams tab's inactive list and auto-open when a search matches inside them.
const playersAdminExpanded = { other: false, deactivated: false };

function togglePlayersAdminGroup(key) {
  playersAdminExpanded[key] = !playersAdminExpanded[key];
  renderPlayersAdmin();
}

function renderPlayersAdmin() {
  const container = document.getElementById('players-admin-list');
  if (!container) return;

  if (!state.activityData) {
    computeActivityData().then(() => renderPlayersAdmin());
    return;
  }

  const search = (document.getElementById('players-admin-search')?.value || '').toLowerCase();
  const byName = (a, b) => a.name.localeCompare(b.name);
  const matches = p => !search || p.name.toLowerCase().includes(search);
  const useActivity = state.activityData.totalTrackedRounds >= 8;

  const rostered    = state.players.filter(p => p.active !== false);
  const recent      = rostered.filter(p => !useActivity || !isInactivePlayer(p.id)).sort(byName);
  const other       = useActivity ? rostered.filter(p => isInactivePlayer(p.id)).sort(byName) : [];
  const deactivated = state.players.filter(p => p.active === false).sort(byName);

  if (![...recent, ...other, ...deactivated].some(matches)) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;padding:8px 0;">No players found.</p>';
    return;
  }

  function buildRow(p, showLastPlayed) {
    const isActive = p.active !== false;
    const avg      = p.avg_score != null ? parseFloat(p.avg_score).toFixed(1) : '—';
    let meta = `${p.rounds_played || 0} rounds · avg ${avg}`;
    if (showLastPlayed && useActivity) {
      const offset = state.activityData.playerActivity.get(p.id);
      meta += offset === undefined ? ' · never played' : ` · last played ${offset} rounds ago`;
    }
    const venmo = venmoHandle(p.venmo) ? 'Venmo @' + venmoHandle(p.venmo) : null;
    const contactLine = (p.email || p.phone || venmo)
      ? `<div class="player-admin-meta" style="margin-top:2px;">${[p.email, p.phone, venmo].filter(Boolean).map(escHtml).join(' · ')}</div>`
      : '';
    return `
      <div class="player-admin-row${isActive ? '' : ' player-inactive'}">
        <div style="flex:1;min-width:0;">
          <div class="player-admin-name">${escHtml(p.name)}${p.is_commish ? ` <span style="font-family:'DM Mono',monospace;font-size:10px;letter-spacing:1px;text-transform:uppercase;color:var(--gold);">Commish</span>` : ''}</div>
          <div class="player-admin-meta">${meta}</div>
          ${contactLine}
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button class="btn btn-outline btn-sm" onclick="togglePlayerEdit('${p.id}')">Edit</button>
          <button class="btn btn-sm ${isActive ? 'btn-outline' : 'btn-gold'}"
            onclick="togglePlayerActive('${p.id}', ${!isActive})">
            ${isActive ? 'Deactivate' : 'Reactivate'}
          </button>
        </div>
      </div>
      <div id="edit-${p.id}" style="display:none;padding:12px 0 4px;border-bottom:1px solid var(--border);margin-bottom:4px;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <input type="text" id="edit-name-${p.id}" value="${escHtml(p.name)}" placeholder="Name (e.g. Randy K.)"
            style="flex:1 1 100%;padding:7px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--warm-white);">
          <input type="email" id="edit-email-${p.id}" value="${escHtml(p.email || '')}" placeholder="Email"
            style="flex:1;min-width:160px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--warm-white);">
          <input type="tel" id="edit-phone-${p.id}" value="${escHtml(p.phone || '')}" placeholder="Phone"
            style="flex:1;min-width:130px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--warm-white);">
          <input type="text" id="edit-venmo-${p.id}" value="${escHtml(venmoHandle(p.venmo) ? '@' + venmoHandle(p.venmo) : '')}" placeholder="Venmo (@handle)"
            style="flex:1;min-width:150px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--warm-white);">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;flex:1 1 100%;">
            <input type="checkbox" id="edit-commish-${p.id}" ${p.is_commish ? 'checked' : ''}>
            Commish (shows in the Lead Commish dropdown)
          </label>
          <button class="btn btn-primary btn-sm" onclick="savePlayerEdit('${p.id}')">Save</button>
          <button class="btn btn-outline btn-sm" onclick="togglePlayerEdit('${p.id}')">Cancel</button>
        </div>
      </div>
    `;
  }

  const count = n => `${n} player${n !== 1 ? 's' : ''}`;
  let html = '';

  if (other.length || deactivated.length) {
    html += `
      <div style="margin-bottom:6px;display:flex;align-items:center;gap:10px;">
        <div class="section-label" style="margin:0;">Recent Players</div>
        <div style="flex:1;height:1px;background:var(--border);"></div>
        <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);">${count(recent.length)}${useActivity ? ' · played in last 8 rounds' : ''}</span>
      </div>
    `;
  }
  const recentShown = recent.filter(matches);
  if (recentShown.length) html += recentShown.map(p => buildRow(p, false)).join('');
  else if (!search) html += '<div style="font-size:13px;color:var(--text-muted);padding:8px 0;">No recent players.</div>';

  function collapsible(key, title, list, note) {
    if (!list.length) return '';
    const shown = list.filter(matches);
    const expanded = (search && shown.length > 0) || playersAdminExpanded[key];
    let out = `
      <div class="inactive-section-toggle" onclick="togglePlayersAdminGroup('${key}')">
        <span>${title}</span>
        <span>${count(list.length)} · ${expanded ? 'hide ▲' : 'expand ▼'}</span>
      </div>
      <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--text-muted);margin-bottom:8px;margin-top:2px;">${note}</div>
    `;
    if (expanded && shown.length) out += shown.map(p => buildRow(p, key === 'other')).join('');
    else if (expanded && search) out += '<div style="font-size:13px;color:var(--text-muted);padding:4px 0;">No matches here.</div>';
    return out;
  }

  html += collapsible('other', 'Other Players', other,
    "Hasn't played in the last 8 rounds — still shows at check-in");
  html += collapsible('deactivated', 'Deactivated', deactivated,
    "Hidden from check-in — Reactivate to bring back");

  container.innerHTML = html;
}

function togglePlayerEdit(playerId) {
  const el = document.getElementById('edit-' + playerId);
  if (el) el.style.display = el.style.display === 'none' ? '' : 'none';
}

// Scores, averages and payouts all hang off player_id, so a rename shows up
// everywhere (History included) without touching any round data.
async function savePlayerEdit(playerId) {
  const name  = document.getElementById('edit-name-' + playerId)?.value.replace(/\s+/g, ' ').trim();
  const email = document.getElementById('edit-email-' + playerId)?.value.trim() || null;
  const phone = document.getElementById('edit-phone-' + playerId)?.value.trim() || null;
  const venmo = venmoHandle(document.getElementById('edit-venmo-' + playerId)?.value);
  const is_commish = !!document.getElementById('edit-commish-' + playerId)?.checked;
  if (!db) return;
  if (!name) { toast('Name can\'t be blank.'); return; }
  const p = state.players.find(p => p.id === playerId);
  const renamed = p && p.name !== name;

  const { error } = await db.from('players').update({ name, email, phone, venmo, is_commish }).eq('id', playerId);
  if (error) {
    toast(error.code === '23505' ? `"${name}" is already on the roster.` : 'Error: ' + error.message);
    return;
  }
  // RSVP rows keep a copy of the name for the list; keep it in step.
  if (renamed) await db.from('rsvps').update({ name }).eq('player_id', playerId);

  if (p) Object.assign(p, { name, email, phone, venmo, is_commish });
  state.activityData = null;
  state.seasonLedger = null;
  toast(renamed ? `Renamed to ${name}.` : 'Player saved.');
  renderPlayersAdmin();
}

async function deleteRound(roundId) {
  if (!db) { toast('No DB connected.'); return; }
  if (!confirm('Delete this round? Player stats will be recalculated. This cannot be undone.')) return;

  // Get affected player IDs before deletion
  const { data: rps } = await db.from('round_players').select('player_id').eq('round_id', roundId);
  const playerIds = [...new Set((rps || []).map(r => r.player_id).filter(Boolean))];

  // Delete round (cascades to round_players and round_results)
  const { error } = await db.from('rounds').delete().eq('id', roundId);
  if (error) { toast('Error deleting round: ' + error.message); return; }

  // Recalculate stats for each affected player from their remaining finalized rounds.
  for (const pid of playerIds) {
    await recalcPlayerStats(pid);
  }

  toast('Round deleted and stats updated.');

  // If deleted round was the active round, clear it
  if (state.currentRoundId === roundId) {
    state.currentRound    = null;
    state.currentRoundId  = null;
    localStorage.removeItem('whg_round_id');
    localStorage.removeItem('whg_team_scores');
  }

  // Reload players and re-render
  state.activityData = null;
  state.seasonLedger = null;
  await loadPlayers();
  await renderHistory();
}

async function renderHistory() {
  const list = document.getElementById('history-list');
  if (!list) return;

  list.innerHTML = '<div class="loading">Loading rounds…</div>';

  if (!db) {
    list.innerHTML = '<div class="empty-state"><div class="icon">📋</div><p>Connect Supabase to see round history.</p></div>';
    return;
  }

  const { data: rounds, error } = await db
    .from('rounds')
    .select('*, lead_commish:players!lead_commish_id(name)')
    .eq('status', 'complete')
    .order('date', { ascending: false });

  if (error) {
    list.innerHTML = '<p style="color:var(--text-muted)">Error loading history.</p>';
    return;
  }

  if (!rounds?.length) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="icon">🏌️</div>
        <p>No completed rounds yet. Finish your first round and it'll appear here!</p>
      </div>
    `;
    return;
  }

  state.historyRounds = rounds;

  list.innerHTML = rounds.map(r => {
    const dateObj  = new Date(r.date + 'T12:00:00');
    const dateFmt  = dateObj.toLocaleDateString('en-US', { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' });
    return `
      <div class="history-card" id="hcard-${r.id}">
        <div class="history-card-header" onclick="toggleHistoryCard('${r.id}', document.getElementById('hcard-${r.id}'))" style="cursor:pointer;">
          <div>
            <div class="history-date">${dateFmt}</div>
            <div class="history-meta">${r.course}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <button title="Copy link to this round" onclick="event.stopPropagation();shareRound('${r.id}')"
              style="background:none;border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:13px;cursor:pointer;color:var(--text-muted);">🔗</button>
            ${state.isCommish ? `<button title="Post results to GroupMe" class="commish-only" onclick="event.stopPropagation();confirmPostToGroupMe('results', '${r.id}', 'Post these results to GroupMe?', 'Results posted to GroupMe')"
              style="background:none;border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:13px;cursor:pointer;color:var(--text-muted);">📣</button>` : ''}
            ${state.isCommish ? `<button class="btn btn-danger btn-sm commish-only" onclick="event.stopPropagation();deleteRound('${r.id}')" style="font-size:11px;padding:3px 8px;">Delete</button>` : ''}
            <span class="history-expand">▼</span>
          </div>
        </div>
        <div class="history-body" id="hbody-${r.id}">
          <div class="loading">Loading…</div>
        </div>
      </div>
    `;
  }).join('');

  // Auto-open deep-linked round
  if (_pendingRoundOpen) {
    const pendingId = _pendingRoundOpen;
    _pendingRoundOpen = null;
    const el   = document.getElementById('hcard-' + pendingId);
    const body = document.getElementById('hbody-' + pendingId);
    if (el && body) {
      el.classList.add('open');
      setTimeout(async () => {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        await loadHistoryRoundData(pendingId, body);
      }, 100);
    }
  }
}

function shareRound(roundId) {
  const url = `${window.location.origin}${window.location.pathname}?round=${roundId}`;
  navigator.clipboard.writeText(url).then(() => toast('Round link copied!'));
}

async function toggleHistoryCard(roundId, el) {
  el.classList.toggle('open');
  const body    = document.getElementById('hbody-' + roundId);
  const isOpen  = el.classList.contains('open');
  if (isOpen && body.innerHTML.includes('Loading')) {
    await loadHistoryRoundData(roundId, body);
  }
}

async function loadHistoryRoundData(roundId, container) {
  const round = state.historyRounds.find(r => r.id === roundId);

  const [{ data: rps }, { data: results }] = await Promise.all([
    db.from('round_players').select('*, players(name)').eq('round_id', roundId).not('team', 'is', null),
    db.from('round_results').select('*, players(name)').eq('round_id', roundId).order('total_winnings', { ascending: false }),
  ]);

  if (!rps?.length) {
    container.innerHTML = '<p style="color:var(--text-muted);font-size:13px;">No data found.</p>';
    return;
  }

  // Group by team
  const teams = {};
  rps.forEach(rp => {
    if (!teams[rp.team]) teams[rp.team] = [];
    teams[rp.team].push(rp);
  });

  // Determine winning teams from round_results (team_winnings > 0)
  const winnerPlayerIds = new Set(
    (results || []).filter(r => r.team_winnings > 0).map(r => r.player_id)
  );
  const winTeams = [...new Set(
    rps.filter(rp => winnerPlayerIds.has(rp.player_id)).map(rp => rp.team)
  )];

  const totalPot   = rps.length * (parseFloat(round?.buyin_per_player) || 0);
  const numPlayers = rps.length;

  const commishName = round?.lead_commish?.name;
  let html = `
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
      <span style="font-family:'DM Mono',monospace;font-size:11px;color:var(--text-muted);">
        ${numPlayers} players · $${totalPot.toFixed(0)} pot${commishName ? ` · commish: ${commishName}` : ''}
      </span>
    </div>
    <div class="teams-grid">
  `;

  const savedTeamScores = round?.team_scores || {};
  const savedNarratives = round?.round_state?.teamNarratives || {};
  Object.entries(teams).sort().forEach(([t, tRps]) => {
    const isWin = winTeams.includes(t);
    const tScore = savedTeamScores[t];
    html += `
      <div class="team-card ${isWin ? 'winning' : ''}">
        <div class="team-card-header">
          <span class="team-label" style="color:${TEAM_COLORS[t] || 'var(--green)'}">Team ${t}</span>
          ${tScore != null ? `<span class="team-score-badge${isWin ? ' winner' : ''}">${isWin ? '🏆 ' : ''}${tScore}</span>` : (isWin ? `<span class="team-score-badge winner">🏆</span>` : '')}
        </div>
        ${savedNarratives[t] ? `<p class="team-narrative">${escapeHtml(savedNarratives[t])}</p>` : ''}
        ${tRps.map(rp => `
          <div class="team-member">
            <span class="member-name">${rp.players?.name || '?'}</span>
            <span style="font-family:'DM Mono',monospace;font-size:12px;color:var(--text-muted);">${rp.score !== null && rp.score !== undefined ? rp.score : '—'}</span>
          </div>
        `).join('')}
      </div>
    `;
  });

  html += '</div>';

  // Build rpId -> player name map for skins/CTH lookup
  const rpNameMap = {};
  rps.forEach(rp => { rpNameMap[rp.id] = rp.players?.name || '?'; });

  // Skins detail
  const holeWinners = round?.round_state?.holeWinners || {};
  const holeNums = Object.keys(holeWinners).map(Number).sort((a, b) => a - b);
  if (holeNums.length) {
    html += `<div class="section-label">Skins</div>`;
    html += `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">`;
    holeNums.forEach(h => {
      const name = rpNameMap[holeWinners[h]] || '?';
      html += `<span style="font-size:12px;font-family:'DM Mono',monospace;background:var(--cream);border:1px solid var(--border);border-radius:6px;padding:4px 10px;">Hole ${h}: <strong>${name}</strong></span>`;
    });
    html += `</div>`;
  }

  // CTH detail
  const cthWinners = round?.round_state?.cthWinners || {};
  const cthEntries = [
    cthWinners.hole2 ? { hole: 2, rpId: cthWinners.hole2 } : null,
    cthWinners.hole5 ? { hole: 5, rpId: cthWinners.hole5 } : null,
  ].filter(Boolean);
  if (cthEntries.length) {
    html += `<div class="section-label">Closest to the Hole</div>`;
    html += `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">`;
    cthEntries.forEach(({ hole, rpId }) => {
      const name = rpNameMap[rpId] || '?';
      html += `<span style="font-size:12px;font-family:'DM Mono',monospace;background:var(--cream);border:1px solid var(--gold);border-radius:6px;padding:4px 10px;">Hole ${hole}: <strong>${name}</strong></span>`;
    });
    html += `</div>`;
  }

  // Tiebreaker summary (if applicable)
  const tbScores   = round?.round_state?.tiebreakerScores || {};
  const savedTS    = round?.team_scores || {};
  const tsVals     = Object.values(savedTS).filter(s => typeof s === 'number');
  if (tsVals.length) {
    const minTS    = Math.min(...tsVals);
    const tiedTeamsList = Object.entries(savedTS).filter(([, s]) => s === minTS).map(([t]) => t);
    if (tiedTeamsList.length > 1 && Object.keys(tbScores).length) {
      let teamsInPlay = [...tiedTeamsList];
      let resolvedHole = null, resolvedWinners = null;
      for (let h = 9; h >= 1; h--) {
        const hScores = teamsInPlay.map(t => tbScores[t]?.[h]);
        if (hScores.some(s => s === undefined)) break;
        const minH = Math.min(...hScores);
        const resolved = teamsInPlay.filter(t => tbScores[t][h] === minH);
        if (resolved.length < teamsInPlay.length) { resolvedHole = h; resolvedWinners = resolved; break; }
      }
      if (resolvedHole !== null) {
        const holeDetail = tiedTeamsList.map(t => `${t}:${tbScores[t]?.[resolvedHole] ?? '?'}`).join('  ');
        html += `
          <div style="margin:12px 0;padding:10px 14px;background:#fdf3d8;border:1px solid var(--gold);border-radius:8px;font-size:13px;">
            ⚔️ <strong>Tiebreaker</strong> — Teams ${tiedTeamsList.join(' & ')} tied at ${minTS}.
            Team ${resolvedWinners.join(' & ')} won on hole ${resolvedHole}
            <span style="font-family:'DM Mono',monospace;color:var(--text-muted);margin-left:6px;">(${holeDetail})</span>
          </div>
        `;
      }
    }
  }

  // Payouts table
  const payoutRows = results?.filter(r => r.total_winnings > 0) || [];
  if (payoutRows.length) {
    html += `<div class="section-label">Payouts</div>`;
    html += `<table class="lb-table"><tbody>`;
    payoutRows.forEach(r => {
      html += `
        <tr>
          <td style="font-weight:500">${r.players?.name || '?'}</td>
          <td style="font-family:'DM Mono',monospace;color:var(--green);font-weight:500;">
            $${parseFloat(r.total_winnings).toFixed(2)}
          </td>
        </tr>
      `;
    });
    html += '</tbody></table>';
  }

  container.innerHTML = html;
}

// ===== TIEBREAKER =====
// Holds the raw text of the field being typed in (e.g. a lone "-" on the way to
// a negative score) so the re-render below can't wipe it mid-entry.
let tbPending = null; // { key, value }

function renderTiebreaker(tiedTeams, winningTeams) {
  const card = document.getElementById('tiebreaker-card');
  const content = document.getElementById('tiebreaker-content');
  if (!card || !content) return;
  card.style.display = '';

  const stillTied = winningTeams.length > 1;
  let html = `<p style="font-size:14px;color:var(--text-muted);margin-bottom:16px;">
    Teams ${tiedTeams.join(' & ')} are tied at the same score.
    Enter each team's score per hole starting from hole 9 — lowest score wins.
  </p>`;

  let teamsInPlay = [...tiedTeams];
  let resolvedHole = null;

  for (let h = 9; h >= 1; h--) {
    const scores = teamsInPlay.map(t => ({ team: t, score: state.tiebreakerScores[t]?.[h] }));
    const allEntered = scores.every(s => s.score !== undefined);

    const isWinnerHole = resolvedHole === null && allEntered && (() => {
      const min = Math.min(...scores.map(s => s.score));
      return scores.filter(s => s.score === min).length < scores.length;
    })();

    html += `
      <div style="margin-bottom:14px;padding-bottom:14px;border-bottom:1px solid var(--border);">
        <div class="section-label" style="margin-top:0;margin-bottom:8px;">Hole ${h}${resolvedHole !== null ? ' (not needed)' : ''}</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
    `;

    scores.forEach(({ team, score }) => {
      const color  = TEAM_COLORS[team] || 'var(--green)';
      const locked = resolvedHole !== null;
      const border = score !== undefined && isWinnerHole ? 'var(--gold)' : 'var(--border)';
      html += `
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="tag" style="background:${color}22;color:${color};font-size:13px;">Team ${team}</span>
          <input type="text" inputmode="numeric" pattern="-?[0-9]*" maxlength="4" ${locked ? 'disabled' : ''}
            data-tb-key="${team}-${h}"
            style="width:60px;height:44px;text-align:center;font-size:22px;font-family:'DM Mono',monospace;font-weight:500;border:2px solid ${border};border-radius:8px;background:var(--warm-white);${locked ? 'opacity:0.4;' : ''}"
            value="${score !== undefined ? score : ''}"
            oninput="updateTiebreakerScore(this, '${team}', ${h})">
          ${locked ? '' : `<button type="button" class="tb-sign" title="Plus / minus"
            onclick="flipTiebreakerSign('${team}', ${h})">±</button>`}
        </div>
      `;
    });

    html += '</div>';

    if (allEntered) {
      const min = Math.min(...scores.map(s => s.score));
      const winners = scores.filter(s => s.score === min).map(s => s.team);
      if (winners.length < teamsInPlay.length) {
        resolvedHole = h;
        html += `<div style="margin-top:8px;padding:8px 12px;background:#e8f4ec;border-radius:6px;border:1px solid #a8d4b0;font-size:13px;font-weight:600;color:var(--green);">
          ✓ Team ${winners.join(' & ')} wins hole ${h} — tiebreaker resolved
        </div>`;
        teamsInPlay = winners;
      }
    }

    html += '</div>';
    if (!allEntered && resolvedHole === null) break; // don't show holes we can't reach yet
  }

  content.innerHTML = html;

  // Put the commish back in the field they were typing in, keeping whatever raw
  // text was there (including a bare "-" that isn't a number yet).
  if (tbPending) {
    const el = content.querySelector(`input[data-tb-key="${tbPending.key}"]`);
    if (el) {
      el.value = tbPending.value;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    tbPending = null;
  }
}

function updateTiebreakerScore(el, team, hole) {
  // Golf scores can be negative, zero, or positive — keep digits plus one leading minus.
  const clean = el.value.replace(/[^\d-]/g, '').replace(/(?!^)-/g, '');
  if (clean !== el.value) el.value = clean;

  if (!state.tiebreakerScores[team]) state.tiebreakerScores[team] = {};
  const parsed = parseInt(clean, 10);
  if (!isNaN(parsed)) {
    state.tiebreakerScores[team][hole] = parsed;
  } else {
    delete state.tiebreakerScores[team][hole];
  }

  tbPending = { key: `${team}-${hole}`, value: clean };
  saveRoundState();
  calcAndRenderPayouts();
  tbPending = null;
}

// Flip the sign of a tiebreaker entry — the numeric keypad on phones has no minus key.
function flipTiebreakerSign(team, hole) {
  const el = document.querySelector(`#tiebreaker-content input[data-tb-key="${team}-${hole}"]`);
  if (!el) return;
  el.value = el.value.startsWith('-') ? el.value.slice(1) : '-' + el.value;
  el.focus();
  updateTiebreakerScore(el, team, hole);
}

// ===== RSVP =====
function showRsvpLink(roundId) {
  const section = document.getElementById('rsvp-link-section');
  if (!section) return;
  const url = `${window.location.origin}/rsvp.html?round=${roundId}`;
  document.getElementById('rsvp-link-text').textContent = url;
  section.style.display = '';
}

function copyRsvpLink() {
  const url = document.getElementById('rsvp-link-text').textContent;
  navigator.clipboard.writeText(url).then(() => toast('RSVP link copied!'));
}

async function renderRsvpSummary() {
  const card = document.getElementById('rsvp-summary-card');
  const content = document.getElementById('rsvp-list-content');
  if (!card || !content || !db) return;

  const { data: rsvps, error } = await db
    .from('rsvps')
    .select('id, name, player_id, waitlisted, created_at')
    .eq('round_id', state.currentRound.id)
    .order('created_at');

  if (error) { content.textContent = 'Error loading RSVPs.'; card.style.display = ''; return; }

  state._rsvps = rsvps || []; // cache for copyRsvpList()
  // "In" is alphabetical so names are easy to find; the waitlist stays in RSVP
  // order because that's the order people move up.
  const ins  = state._rsvps.filter(r => !r.waitlisted).sort((a, b) => a.name.localeCompare(b.name));
  const wait = state._rsvps.filter(r => r.waitlisted);
  const cap  = state.currentRound.max_players;

  const fmtTime = t => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const row = (r, i, waitlisted) => `
    <tr>
      <td style="font-family:'DM Mono',monospace;font-size:12px;color:var(--text-muted);width:28px;">${waitlisted ? 'W' : ''}${i + 1}</td>
      <td style="font-weight:500">${escHtml(r.name)}${r.player_id ? '' : ' <span style="font-size:11px;color:var(--text-muted);">· guest, add at check-in</span>'}</td>
      <td style="font-family:'DM Mono',monospace;font-size:12px;">${fmtTime(r.created_at)}</td>
      <td style="text-align:right;white-space:nowrap;">
        ${waitlisted ? `<button class="btn btn-outline btn-sm" onclick="moveRsvpIn('${r.id}')">↑ Move in</button>` : ''}
        <button class="btn btn-outline btn-sm" title="Remove RSVP" onclick="removeRsvp('${r.id}')">✕</button>
      </td>
    </tr>`;

  const rsvpd = new Set(state._rsvps.map(r => r.player_id).filter(Boolean));
  const options = [...state.players]
    .filter(p => !rsvpd.has(p.id) && !String(p.id).startsWith('guest-'))
    .sort((a, b) => (a.active === false) - (b.active === false) || a.name.localeCompare(b.name))
    .map(p => `<option value="${p.id}">${escHtml(p.name)}${p.active === false ? ' (inactive)' : ''}</option>`)
    .join('');

  content.innerHTML = `
    ${state._rsvps.length ? `
    <table class="lb-table" style="margin-top:8px;">
      <thead>
        <tr><th></th><th>Name</th><th>RSVP'd</th><th></th></tr>
      </thead>
      <tbody>
        ${ins.map((r, i) => row(r, i, false)).join('')}
        ${wait.length ? `<tr><td colspan="4" style="font-family:'DM Mono',monospace;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--text-muted);padding-top:14px;">⏳ Waitlist — moves up in this order when someone drops</td></tr>` : ''}
        ${wait.map((r, i) => row(r, i, true)).join('')}
      </tbody>
    </table>` : '<span style="color:var(--text-muted);">No RSVPs yet.</span>'}
    <div style="font-family:'DM Mono',monospace;font-size:11px;color:var(--text-muted);margin-top:8px;">
      ${ins.length}${cap ? `/${cap}` : ''} in${wait.length ? ` · ${wait.length} waitlisted` : ''}${cap && ins.length >= cap ? ' · 🔒 full' : ''}
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px;">
      <select id="rsvp-add-select" style="padding:7px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--warm-white);max-width:240px;">
        <option value="">Add an RSVP…</option>
        <option value="__guest__">Guest (not on roster)…</option>
        ${options}
      </select>
      <button class="btn btn-outline btn-sm" onclick="addRsvp()">+ Add</button>
    </div>
  `;
  card.style.display = '';
}

// Commish edits to the RSVP list. Adds go through the same cap as everyone
// else (a full game puts them on the waitlist); "Move in" overrides the cap.
async function addRsvp() {
  const sel = document.getElementById('rsvp-add-select');
  const val = sel?.value;
  if (!val) { toast('Pick a player to add.'); return; }
  let row;
  if (val === '__guest__') {
    const name = prompt('Guest name:');
    if (!name?.trim()) return;
    row = { round_id: state.currentRound.id, player_id: null, name: name.trim() };
  } else {
    const p = state.players.find(x => x.id === val);
    row = { round_id: state.currentRound.id, player_id: val, name: p?.name || '?' };
  }
  const { data, error } = await db.from('rsvps').insert(row).select('waitlisted').single();
  if (error) { toast(error.code === '23505' ? `${row.name} already RSVP'd.` : 'Error: ' + error.message); return; }
  toast(data.waitlisted ? `Game's full — ${row.name} is on the waitlist. Use ↑ Move in to go over the cap.` : `${row.name} is in.`);
  renderRsvpSummary();
}

async function removeRsvp(id) {
  const r = (state._rsvps || []).find(x => x.id === id);
  if (!r || !confirm(`Remove ${r.name}'s RSVP?`)) return;
  const { error } = await db.from('rsvps').delete().eq('id', id);
  if (error) { toast('Error: ' + error.message); return; }
  toast(`${r.name} removed.`);
  if (!r.waitlisted) await promoteWaitlist(state.currentRound.id);
  renderRsvpSummary();
}

async function moveRsvpIn(id) {
  const r = (state._rsvps || []).find(x => x.id === id);
  if (!r) return;
  await promoteWaitlist(state.currentRound.id, id);
  renderRsvpSummary();
}

// Fills open spots from the waitlist (or moves one named RSVP in). Sheila tags
// whoever moves up in GroupMe, until RSVPs close at 9 AM on round day.
async function promoteWaitlist(roundId, rsvpId) {
  if (!db || !roundId) return;
  const { data, error } = await db.functions.invoke('groupme-post', { body: { kind: 'promote', round_id: roundId, rsvp_id: rsvpId } });
  if (error) { toast('Waitlist: ' + error.message); return; }
  if (data?.promoted?.length) toast(`${data.promoted.join(', ')} moved up from the waitlist.`);
}

function copyRsvpList() {
  const rsvps = state._rsvps;
  if (!rsvps || !rsvps.length) { toast('No RSVPs to copy.'); return; }
  const r = state.currentRound;
  const ins  = rsvps.filter(x => !x.waitlisted).sort((a, b) => a.name.localeCompare(b.name));
  const wait = rsvps.filter(x => x.waitlisted);
  const dateStr = new Date(r.date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const lines = [
    `RSVPs — ${r.course} · ${dateStr}`,
    ...ins.map((p, i) => `${i + 1}. ${p.name}`),
    `(${ins.length} player${ins.length !== 1 ? 's' : ''})`,
    ...(wait.length ? ['', 'Waitlist:', ...wait.map((p, i) => `${i + 1}. ${p.name}`)] : []),
  ];
  navigator.clipboard.writeText(lines.join('\n')).then(() => toast('RSVP list copied!'));
}

async function importRsvps() {
  if (!db || !state.currentRound) return;

  const { data: rsvps, error } = await db
    .from('rsvps')
    .select('player_id, name')
    .eq('round_id', state.currentRound.id)
    .eq('waitlisted', false);

  if (error) { toast('Error loading RSVPs.'); return; }
  if (!rsvps || !rsvps.length) { toast('No RSVPs to import.'); return; }

  let imported = 0;
  let anyInactive = false;
  // Guests RSVP'd in GroupMe ("+ SM") have no player yet — the commish adds them.
  const guests = rsvps.filter(r => !r.player_id).map(r => r.name);
  rsvps.forEach(r => {
    if (r.player_id && state.players.find(p => p.id === r.player_id)) {
      state.checkedIn.add(r.player_id);
      if (!state.teamAssignments[r.player_id]) state.teamAssignments[r.player_id] = '';
      if (isInactivePlayer(r.player_id)) anyInactive = true;
      imported++;
    }
  });
  if (!teamsInactiveExpanded && anyInactive) teamsInactiveExpanded = true;
  await persistTeamAssignmentsBulk();

  renderPlayerAssignList();
  renderTeamPreview();
  updateCalc();
  toast(`Imported ${imported} RSVP${imported !== 1 ? 's' : ''} as checked in.`);
  if (guests.length) {
    alert(`Add ${guests.length === 1 ? 'this guest' : 'these guests'} with + Add Guest (or Paste List):\n\n${guests.join('\n')}`);
  }
}

// ===== GROUPME =====
// Sheila posts to the league chat through the groupme-post edge function.
// We only name the message kind; the function builds the text from the DB.
async function postToGroupMe(kind, roundId, okMsg) {
  if (!db || !roundId) { toast('No round to post.'); return false; }
  const { data, error } = await db.functions.invoke('groupme-post', { body: { kind, round_id: roundId } });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch {}
    toast('GroupMe: ' + msg);
    return false;
  }
  toast(okMsg || 'Posted to GroupMe');
  return !!data?.ok;
}

function confirmPostToGroupMe(kind, roundId, question, okMsg) {
  if (!confirm(question)) return;
  postToGroupMe(kind, roundId, okMsg);
}

// ===== UTIL =====
function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2800);
}
