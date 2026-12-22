#include <algorithm>
#include <array>
#include <chrono>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

using namespace std;

static constexpr int MAX_N = 8;
static constexpr int MAX_CELLS = MAX_N * MAX_N;

struct TrieNode {
    int ch[26];
    bool is_word;
    TrieNode() : is_word(false) { memset(ch, -1, sizeof(ch)); }
};

static vector<TrieNode> trie;

static void add_word(const string& w) {
    int u = 0;
    for (char c : w) {
        int idx = c - 'A';
        if (trie[u].ch[idx] == -1) {
            trie[u].ch[idx] = static_cast<int>(trie.size());
            trie.emplace_back();
        }
        u = trie[u].ch[idx];
    }
    trie[u].is_word = true;
}

static int R, C, NCELLS;
static int LM[MAX_N][MAX_N], WM[MAX_N][MAX_N];
static int VAL[26];
static int rack[26];
static int total_tiles = 0;
static int min_word_len = 2;
static bool require_connected = true;
static bool require_all_tiles = false;
static int all_tiles_bonus = 0;
static int word_mult_mode = 0; // 0 = multiplicative, 1 = additive
static int top_k = 5;
static double time_limit_ms = 15000.0;

static int row_wm_ub[MAX_N], col_wm_ub[MAX_N];
static int cell_ub_mult[MAX_N][MAX_N];
static int suffix_cell_mults[MAX_CELLS + 1][MAX_CELLS];
static int suffix_cell_cnt[MAX_CELLS + 1];

static int board[MAX_N][MAX_N];
static int col_node[MAX_N], col_len[MAX_N];
static int active_letters[26], num_active = 0;

struct Solution {
    int score;
    int tiles_used;
    bool connected;
    vector<int> grid; // R * C entries, -1 empty or 0..25
};

static vector<Solution> solutions;
static int best_score = -1;
static int prune_floor = 0;
static bool timed_out = false;
static long long nodes_visited = 0;
static chrono::steady_clock::time_point t_start;

static inline int combine_wm(int cur, int wm) {
    if (wm <= 1) return cur;
    return word_mult_mode == 0 ? (cur * wm) : (cur + wm - 1);
}

static inline void insert_solution(int sc, int used, bool conn) {
    vector<int> g(NCELLS);
    for (int r = 0; r < R; r++)
        for (int c = 0; c < C; c++)
            g[r * C + c] = board[r][c];

    // Deduplicate identical grids
    for (const auto& s : solutions) {
        if (s.score == sc && s.grid == g) return;
    }

    solutions.push_back({sc, used, conn, move(g)});
    sort(solutions.begin(), solutions.end(), [](const Solution& a, const Solution& b) {
        if (a.score != b.score) return a.score > b.score;
        if (a.tiles_used != b.tiles_used) return a.tiles_used > b.tiles_used;
        return a.grid < b.grid;
    });
    if (static_cast<int>(solutions.size()) > top_k) {
        solutions.resize(top_k);
    }
    if (sc > best_score) best_score = sc;
}

static inline int current_cutoff() {
    if (static_cast<int>(solutions.size()) >= top_k) {
        return max(prune_floor, solutions.back().score);
    }
    return prune_floor;
}

static int rem_vals[MAX_CELLS];
static inline int compute_ub(int pos, int opt_score, int rem_tiles) {
    int ub = opt_score;
    int rem_cells = NCELLS - pos;
    if (rem_tiles > 0 && rem_cells > 0) {
        int cap = suffix_cell_cnt[pos];
        int nv = 0;
        for (int i = 0; i < num_active && nv < cap; i++) {
            int l = active_letters[i];
            int cnt_l = rack[l];
            for (int k = 0; k < cnt_l && nv < cap; k++) rem_vals[nv++] = VAL[l];
        }
        for (int i = 0; i < nv; i++) {
            ub += rem_vals[i] * suffix_cell_mults[pos][i];
        }
    }
    if (all_tiles_bonus > 0 && rem_tiles <= rem_cells) {
        ub += all_tiles_bonus;
    }
    return ub;
}

static bool score_exact(int used, int& out_score, bool& out_conn) {
    if (used == 0) return false;
    if (require_all_tiles && used != total_tiles) return false;

    bool in_word[MAX_N][MAX_N] = {};
    int score = 0;
    int word_count = 0;

    // Horizontal runs
    for (int r = 0; r < R; r++) {
        int c = 0;
        while (c < C) {
            if (board[r][c] == -1) { c++; continue; }
            int c2 = c;
            while (c2 < C && board[r][c2] != -1) c2++;
            int len = c2 - c;
            if (len >= 2) {
                if (len < min_word_len) return false;
                int s = 0, m = 1;
                for (int k = c; k < c2; k++) {
                    s += VAL[board[r][k]] * LM[r][k];
                    m = combine_wm(m, WM[r][k]);
                    in_word[r][k] = true;
                }
                score += s * m;
                word_count++;
            }
            c = c2;
        }
    }

    // Vertical runs
    for (int c = 0; c < C; c++) {
        int r = 0;
        while (r < R) {
            if (board[r][c] == -1) { r++; continue; }
            int r2 = r;
            while (r2 < R && board[r2][c] != -1) r2++;
            int len = r2 - r;
            if (len >= 2) {
                if (len < min_word_len) return false;
                int s = 0, m = 1;
                for (int k = r; k < r2; k++) {
                    s += VAL[board[k][c]] * LM[k][c];
                    m = combine_wm(m, WM[k][c]);
                    in_word[k][c] = true;
                }
                score += s * m;
                word_count++;
            }
            r = r2;
        }
    }

    if (word_count == 0) return false;

    int fr = -1, fc = -1;
    for (int r = 0; r < R; r++) {
        for (int c = 0; c < C; c++) {
            if (board[r][c] != -1) {
                if (!in_word[r][c]) return false;
                if (fr == -1) { fr = r; fc = c; }
            }
        }
    }

    // Connectivity BFS
    bool vis[MAX_N][MAX_N] = {};
    int qr[MAX_CELLS], qc[MAX_CELLS], qh = 0, qt = 0;
    qr[qt] = fr; qc[qt] = fc; qt++;
    vis[fr][fc] = true;
    int seen = 0;
    static const int dr[4] = {-1, 1, 0, 0};
    static const int dc[4] = {0, 0, -1, 1};
    while (qh < qt) {
        int r = qr[qh], c = qc[qh]; qh++;
        seen++;
        for (int d = 0; d < 4; d++) {
            int nr = r + dr[d], nc = c + dc[d];
            if (nr >= 0 && nr < R && nc >= 0 && nc < C && board[nr][nc] != -1 && !vis[nr][nc]) {
                vis[nr][nc] = true;
                qr[qt] = nr; qc[qt] = nc; qt++;
            }
        }
    }
    out_conn = (seen == used);
    if (require_connected && !out_conn) return false;

    if (used == total_tiles) score += all_tiles_bonus;
    out_score = score;
    return true;
}

static void dfs(int pos, int used, int r_node, int r_len, int opt_score) {
    if ((nodes_visited & 65535) == 0 && nodes_visited > 0) {
        double elapsed = chrono::duration<double, milli>(chrono::steady_clock::now() - t_start).count();
        if (elapsed >= time_limit_ms) {
            timed_out = true;
            return;
        }
    }
    nodes_visited++;

    int rem_tiles = total_tiles - used;
    int rem_cells = NCELLS - pos;
    if (require_all_tiles && rem_tiles > rem_cells) return;
    if (compute_ub(pos, opt_score, rem_tiles) < current_cutoff()) return;

    if (pos == NCELLS) {
        for (int c = 0; c < C; c++) {
            if (col_len[c] >= 2 && (col_len[c] < min_word_len || !trie[col_node[c]].is_word)) return;
        }
        int sc = 0;
        bool conn = false;
        if (score_exact(used, sc, conn) && sc >= current_cutoff()) {
            insert_solution(sc, used, conn);
        }
        return;
    }

    int r = pos / C;
    int c = pos % C;
    if (c == 0) { r_node = 0; r_len = 0; }

    // Option 1: place a tile (ordered by value descending to raise cutoff quickly)
    if (rem_tiles > 0) {
        int saved_cn = col_node[c], saved_cl = col_len[c];
        for (int i = 0; i < num_active; i++) {
            int l = active_letters[i];
            if (rack[l] == 0) continue;
            int nrn = trie[r_node].ch[l];
            if (nrn == -1) continue;
            int ncn = trie[saved_cn].ch[l];
            if (ncn == -1) continue;
            int nr_len = r_len + 1;
            int nc_len = saved_cl + 1;

            if (c == C - 1 && nr_len >= 2 && (nr_len < min_word_len || !trie[nrn].is_word)) continue;
            if (r == R - 1 && nc_len >= 2 && (nc_len < min_word_len || !trie[ncn].is_word)) continue;
            if (c == C - 1 && r == R - 1 && nr_len == 1 && nc_len == 1) continue;
            // Prune if a horizontal/vertical run of len < min_word_len cannot possibly reach min_word_len
            if (nr_len >= 2 && nr_len < min_word_len && (C - 1 - c) < (min_word_len - nr_len)) continue;
            if (nc_len >= 2 && nc_len < min_word_len && (R - 1 - r) < (min_word_len - nc_len)) continue;

            rack[l]--;
            board[r][c] = l;
            col_node[c] = ncn;
            col_len[c] = nc_len;
            dfs(pos + 1, used + 1, nrn, nr_len, opt_score + VAL[l] * cell_ub_mult[r][c]);
            col_node[c] = saved_cn;
            col_len[c] = saved_cl;
            rack[l]++;
            if (timed_out) { board[r][c] = -1; return; }
        }
        board[r][c] = -1;
    }

    // Option 2: leave empty
    bool can_empty = true;
    if (r_len >= 2 && (r_len < min_word_len || !trie[r_node].is_word)) can_empty = false;
    if (can_empty && r_len == 1 && r == R - 1) can_empty = false;
    if (can_empty && r_len == 1 && (R - 1 - r) < (min_word_len - 1) && col_len[c - 1] == 1) can_empty = false;
    if (can_empty && col_len[c] >= 2 && (col_len[c] < min_word_len || !trie[col_node[c]].is_word)) can_empty = false;
    if (can_empty && col_len[c] == 1) {
        bool has_h = (c > 0 && board[r - 1][c - 1] != -1) || (c + 1 < C && board[r - 1][c + 1] != -1);
        if (!has_h) can_empty = false;
    }
    if (can_empty) {
        int adj = 0;
        if (r_len == 1) {
            int l = board[r][c - 1];
            adj -= VAL[l] * LM[r][c - 1] * row_wm_ub[r];
        }
        if (col_len[c] == 1) {
            int l = board[r - 1][c];
            adj -= VAL[l] * LM[r - 1][c] * col_wm_ub[c];
        }
        int saved_cn = col_node[c], saved_cl = col_len[c];
        board[r][c] = -1;
        col_node[c] = 0;
        col_len[c] = 0;
        dfs(pos + 1, used, 0, 0, opt_score + adj);
        col_node[c] = saved_cn;
        col_len[c] = saved_cl;
    }
}

static void json_escape(ostream& os, const string& s) {
    os << '"';
    for (char ch : s) {
        if (ch == '"' || ch == '\\') os << '\\' << ch;
        else if (ch == '\n') os << "\\n";
        else os << ch;
    }
    os << '"';
}

static void emit_solution_json(ostream& os, const Solution& sol) {
    os << "{\"score\":" << sol.score
       << ",\"tiles_used\":" << sol.tiles_used
       << ",\"connected\":" << (sol.connected ? "true" : "false")
       << ",\"grid\":[";
    for (int r = 0; r < R; r++) {
        if (r) os << ',';
        os << '[';
        for (int c = 0; c < C; c++) {
            if (c) os << ',';
            int v = sol.grid[r * C + c];
            if (v < 0) os << "\"\"";
            else os << '"' << static_cast<char>('A' + v) << '"';
        }
        os << ']';
    }
    os << "],\"words\":[";
    bool first_w = true;
    auto emit_word = [&](const string& dir, int r0, int c0, int r1, int c1) {
        string w;
        int base_sum = 0, wmult = 1;
        int dr = (dir == "V" ? 1 : 0), dc = (dir == "H" ? 1 : 0);
        int rr = r0, cc = c0;
        ostringstream breakdown;
        breakdown << '[';
        bool first_t = true;
        while (true) {
            int l = sol.grid[rr * C + cc];
            w.push_back(static_cast<char>('A' + l));
            int lv = VAL[l];
            int lm = LM[rr][cc];
            int wm = WM[rr][cc];
            base_sum += lv * lm;
            wmult = combine_wm(wmult, wm);
            if (!first_t) breakdown << ',';
            first_t = false;
            breakdown << "{\"letter\":\"" << static_cast<char>('A' + l)
                      << "\",\"r\":" << rr << ",\"c\":" << cc
                      << ",\"val\":" << lv << ",\"lm\":" << lm << ",\"wm\":" << wm << '}';
            if (rr == r1 && cc == c1) break;
            rr += dr; cc += dc;
        }
        breakdown << ']';
        if (!first_w) os << ',';
        first_w = false;
        os << "{\"word\":\"" << w
           << "\",\"dir\":\"" << dir
           << "\",\"r0\":" << r0 << ",\"c0\":" << c0
           << ",\"r1\":" << r1 << ",\"c1\":" << c1
           << ",\"base\":" << base_sum
           << ",\"mult\":" << wmult
           << ",\"score\":" << (base_sum * wmult)
           << ",\"tiles\":" << breakdown.str() << '}';
    };

    for (int r = 0; r < R; r++) {
        int c = 0;
        while (c < C) {
            if (sol.grid[r * C + c] == -1) { c++; continue; }
            int c2 = c;
            while (c2 < C && sol.grid[r * C + c2] != -1) c2++;
            if (c2 - c >= 2) emit_word("H", r, c, r, c2 - 1);
            c = c2;
        }
    }
    for (int c = 0; c < C; c++) {
        int r = 0;
        while (r < R) {
            if (sol.grid[r * C + c] == -1) { r++; continue; }
            int r2 = r;
            while (r2 < R && sol.grid[r2 * C + c] != -1) r2++;
            if (r2 - r >= 2) emit_word("V", r, c, r2 - 1, c);
            r = r2;
        }
    }
    os << "],\"bonus\":" << (sol.tiles_used == total_tiles ? all_tiles_bonus : 0) << '}';
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    if (!(cin >> R >> C)) {
        cerr << "Invalid input: missing dimensions\n";
        return 1;
    }
    if (R < 2 || R > MAX_N || C < 2 || C > MAX_N) {
        cerr << "Invalid dimensions (expected 2..8)\n";
        return 1;
    }
    NCELLS = R * C;

    string dict_path, rack_str;
    cin >> ws;
    if (!getline(cin, dict_path) || !(cin >> rack_str)) {
        cerr << "Invalid input: missing dictionary or rack\n";
        return 1;
    }
    for (int i = 0; i < 26; i++) {
        if (!(cin >> VAL[i])) {
            cerr << "Invalid input: missing tile values\n";
            return 1;
        }
        VAL[i] = max(0, min(100, VAL[i]));
    }
    int req_conn_i = 1, req_all_i = 0;
    if (!(cin >> min_word_len >> req_conn_i >> req_all_i >> all_tiles_bonus >> word_mult_mode >> top_k >> time_limit_ms)) {
        cerr << "Invalid input: missing options\n";
        return 1;
    }
    min_word_len = max(2, min(max(R, C), min_word_len));
    require_connected = (req_conn_i != 0);
    require_all_tiles = (req_all_i != 0);
    all_tiles_bonus = max(0, min(500, all_tiles_bonus));
    word_mult_mode = (word_mult_mode == 1) ? 1 : 0;
    top_k = max(1, min(50, top_k));
    time_limit_ms = max(100.0, min(120000.0, time_limit_ms));

    for (int r = 0; r < R; r++)
        for (int c = 0; c < C; c++) {
            if (!(cin >> LM[r][c])) { cerr << "Invalid input: missing LM\n"; return 1; }
            LM[r][c] = max(1, min(10, LM[r][c]));
        }
    for (int r = 0; r < R; r++)
        for (int c = 0; c < C; c++) {
            if (!(cin >> WM[r][c])) { cerr << "Invalid input: missing WM\n"; return 1; }
            WM[r][c] = max(1, min(10, WM[r][c]));
        }

    memset(rack, 0, sizeof(rack));
    total_tiles = 0;
    for (char ch : rack_str) {
        char u = static_cast<char>(toupper(static_cast<unsigned char>(ch)));
        if (u >= 'A' && u <= 'Z') {
            rack[u - 'A']++;
            total_tiles++;
        }
    }
    if (total_tiles > MAX_CELLS) {
        cerr << "Invalid input: rack exceeds maximum of " << MAX_CELLS << " tiles\n";
        return 1;
    }
    if (total_tiles == 0) {
        cout << "{\"status\":\"empty\",\"solutions\":[],\"nodes\":0,\"elapsed_ms\":0,\"playable_words\":0}\n";
        return 0;
    }

    num_active = 0;
    for (int i = 0; i < 26; i++)
        if (rack[i] > 0) active_letters[num_active++] = i;
    sort(active_letters, active_letters + num_active, [](int a, int b) {
        return VAL[a] != VAL[b] ? VAL[a] > VAL[b] : a < b;
    });

    // Compute upper bound multipliers per cell
    for (int r = 0; r < R; r++) {
        row_wm_ub[r] = 1;
        for (int c = 0; c < C; c++) row_wm_ub[r] = combine_wm(row_wm_ub[r], WM[r][c]);
    }
    for (int c = 0; c < C; c++) {
        col_wm_ub[c] = 1;
        for (int r = 0; r < R; r++) col_wm_ub[c] = combine_wm(col_wm_ub[c], WM[r][c]);
    }
    for (int r = 0; r < R; r++)
        for (int c = 0; c < C; c++)
            cell_ub_mult[r][c] = LM[r][c] * (row_wm_ub[r] + col_wm_ub[c]);

    for (int p = 0; p <= NCELLS; p++) {
        vector<int> ms;
        for (int i = p; i < NCELLS; i++) ms.push_back(cell_ub_mult[i / C][i % C]);
        sort(ms.rbegin(), ms.rend());
        suffix_cell_cnt[p] = static_cast<int>(ms.size());
        for (int i = 0; i < suffix_cell_cnt[p]; i++) suffix_cell_mults[p][i] = ms[i];
    }

    // Build trie containing only playable words from the rack
    int max_wlen = max(R, C);
    trie.clear();
    trie.emplace_back();
    ifstream fin(dict_path);
    if (!fin) {
        cerr << "Failed to open dictionary: " << dict_path << "\n";
        return 2;
    }
    string w;
    int playable_words = 0;
    while (fin >> w) {
        int wl = static_cast<int>(w.size());
        if (wl < min_word_len || wl > max_wlen) continue;
        bool ok = true;
        int cnt[26] = {};
        for (char& ch : w) {
            ch = static_cast<char>(toupper(static_cast<unsigned char>(ch)));
            if (ch < 'A' || ch > 'Z') { ok = false; break; }
            int idx = ch - 'A';
            cnt[idx]++;
            if (cnt[idx] > rack[idx]) { ok = false; break; }
        }
        if (ok) {
            add_word(w);
            playable_words++;
        }
    }

    int max_ub = compute_ub(0, 0, total_tiles);
    t_start = chrono::steady_clock::now();

    bool optimal_proven = false;
    bool phase2_timeout = false;
    int floor_step = max(8, max_ub / 10);
    int cur_floor = max(0, max_ub - floor_step);
    vector<Solution> last_complete_solutions;

    // Phase 1: Prove global #1 optimum by lowering floor until best_score >= cur_floor
    // Phase 2: If more solutions requested for top_k, continue lowering until solutions.size() >= top_k or floor==0
    while (true) {
        for (int r = 0; r < R; r++)
            for (int c = 0; c < C; c++) board[r][c] = -1;
        memset(col_node, 0, sizeof(col_node));
        memset(col_len, 0, sizeof(col_len));
        prune_floor = cur_floor;
        solutions.clear();
        best_score = -1;

        dfs(0, 0, 0, 0, 0);
        if (timed_out) {
            if (!last_complete_solutions.empty()) solutions = move(last_complete_solutions);
            if (optimal_proven) phase2_timeout = true;
            break;
        }
        last_complete_solutions = solutions;

        if (!optimal_proven && best_score >= cur_floor) {
            optimal_proven = true;
        }
        if (optimal_proven && static_cast<int>(solutions.size()) >= top_k) break;
        if (cur_floor == 0) {
            optimal_proven = !solutions.empty();
            break;
        }
        cur_floor = max(0, cur_floor - floor_step);
    }

    double elapsed_ms = chrono::duration<double, milli>(chrono::steady_clock::now() - t_start).count();
    string status;
    if (solutions.empty()) {
        status = timed_out ? "timeout" : "infeasible";
    } else if (optimal_proven) {
        status = "optimal";
    } else {
        status = timed_out ? "timeout" : "done";
    }

    cout << "{\"status\":";
    json_escape(cout, status);
    cout << ",\"optimal_proven\":" << (optimal_proven ? "true" : "false")
         << ",\"phase2_timeout\":" << (phase2_timeout ? "true" : "false")
         << ",\"upper_bound\":" << max_ub
         << ",\"nodes\":" << nodes_visited
         << ",\"elapsed_ms\":" << elapsed_ms
         << ",\"playable_words\":" << playable_words
         << ",\"solutions\":[";
    for (size_t i = 0; i < solutions.size(); i++) {
        if (i) cout << ',';
        emit_solution_json(cout, solutions[i]);
    }
    cout << "]}\n";
    return 0;
}
