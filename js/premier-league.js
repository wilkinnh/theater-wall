// ESPN publishes the table and the day's fixtures on separate feeds.
class PremierLeaguePanel {
    constructor() {
        this.matches = [];
        this.playedBefore = new Map();
        this.showScores = false;
        this.refresh();
        this.timer = setInterval(() => {
            this.showScores = !this.showScores && this.otherMatches().length > 0;
            this.paint();
            this.refresh();
        }, 30000);
    }

    stop() {
        clearInterval(this.timer);
        this.stopped = true;
        this.request?.abort();
    }

    paint() {
        if (this.stopped) return;
        const panel = document.getElementById('premier-league');
        if (!panel) return;
        const html = this.content();
        if (html === this.lastContent) return;
        panel.innerHTML = html;
        this.lastContent = html;
    }

    async refresh() {
        const now = new Date();
        const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
            .map(n => String(n).padStart(2, '0')).join('');
        if (day !== this.day) {
            this.day = day;
            this.matches = [];
            this.playedBefore.clear();
            this.showScores = false;
        }

        this.request = new AbortController();
        const timeout = setTimeout(() => this.request.abort(), 15000);
        const get = async path => {
            const response = await fetch('https://site.api.espn.com/apis/' + path,
                { signal: this.request.signal, cache: 'no-store' });
            if (!response.ok) throw new Error('ESPN ' + response.status);
            return response.json();
        };
        const [table, scores] = await Promise.allSettled([
            get('v2/sports/soccer/eng.1/standings'),
            get('site/v2/sports/soccer/eng.1/scoreboard?dates=' + day)
        ]);
        clearTimeout(timeout);
        if (this.stopped) return;

        const entries = table.value?.children?.[0]?.standings?.entries;
        const events = scores.value?.events;
        if (entries?.length) this.entries = entries;
        if (Array.isArray(events)) {
            this.matches = events.map(event => {
                const game = event.competitions?.[0];
                return {
                    date: event.date,
                    status: (game?.status || event.status)?.type,
                    home: game?.competitors?.find(c => c.homeAway === 'home'),
                    away: game?.competitors?.find(c => c.homeAway === 'away')
                };
            }).filter(m => m.home && m.away && m.status &&
                new Date(m.date).toDateString() === now.toDateString());
        }
        if (this.entries) this.rows = this.liveTable();
        this.stale = !entries?.length || !Array.isArray(events);
        this.paint();
    }

    otherMatches() {
        const active = side => (this.attrs.team_id != null && String(side.team.id) === String(this.attrs.team_id))
            || side.team.abbreviation === (this.attrs.team_abbr || (this.entityId === 'sensor.arsenal' ? 'ARS' : ''));
        return this.matches.filter(m => !active(m.home) && !active(m.away));
    }

    liveTable() {
        // Rebuild from the unmodified feed on every update, including VAR reversals.
        const rows = this.entries.map((entry, rank) => {
            const stats = Object.fromEntries(entry.stats.map(s => [s.name, Number(s.value ?? s.displayValue)]));
            return {
                id: String(entry.team.id), name: entry.team.abbreviation, rank,
                played: stats.gamesPlayed, points: stats.points,
                gd: stats.pointDifferential ?? stats.goalDifference ?? 0,
                goals: stats.pointsFor ?? stats.goalsFor ?? 0
            };
        });
        for (const {home, away, status} of this.matches) {
            const live = status.state === 'in';
            if (!live && status.state !== 'pre' && !status.completed) continue;
            for (const [side, opponent] of [[home, away], [away, home]]) {
                const row = rows.find(r => r.id === String(side.team.id));
                if (!row) continue;
                // Keep a just-finished result until the table's games played catches up.
                if (!this.playedBefore.has(row.id)) {
                    if (!live && status.state !== 'pre') continue;
                    this.playedBefore.set(row.id, row.played);
                }
                if (status.state === 'pre' || row.played > this.playedBefore.get(row.id) ||
                    (!live && !Number.isFinite(row.played))) continue;
                const scored = Number(side.score);
                const conceded = Number(opponent.score);
                if (!Number.isFinite(scored + conceded)) continue;
                row.points += scored > conceded ? 3 : scored === conceded ? 1 : 0;
                row.gd += scored - conceded;
                row.goals += scored;
                row.live = live;
            }
        }
        return rows.sort((a, b) => b.points - a.points || b.gd - a.gd ||
            b.goals - a.goals || a.rank - b.rank).slice(0, 6);
    }

    render(attrs) {
        this.attrs = attrs;
        this.lastContent = this.content();
        return `
            <div class="game-stats sport-soccer pl-panel">
                <div class="sport-header soccer-header">
                    <div id="premier-league-clock" class="soccer-clock">${this.escape(attrs.clock || 'N/A')}</div>
                </div>
                <div id="premier-league">${this.lastContent}</div>
            </div>`;
    }

    escape(value) {
        return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    matchLabel(status, date) {
        if (status.completed) return 'FT';
        if (status.state === 'pre' && (!status.name || status.name === 'STATUS_SCHEDULED')) {
            return new Date(date).toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'});
        }
        const detail = status.shortDetail || status.description || '';
        if (/half.?time|^HT$/i.test(detail)) return 'HT';
        if (/postponed/i.test(detail)) return 'PPD';
        if (/cancelled/i.test(detail)) return 'CXL';
        if (/suspended/i.test(detail)) return 'SUS';
        if (/delayed/i.test(detail)) return 'DLY';
        const minute = detail.match(/^(\d+)(?:['′]?\s*\+\s*(\d+))?['′]/);
        if (minute) return minute[2] ? `${minute[1]}+${minute[2]}′` : `${minute[1]}′`;
        return detail && detail.length <= 5 ? detail : status.state === 'in' ? 'Live' : 'TBD';
    }

    content() {
        const others = this.otherMatches();
        const warning = this.stale ? '<div class="pl-warning">Updates delayed</div>' : '';
        if ((this.showScores || !this.entries) && others.length) {
            return '<div class="pl-fixtures">' + warning + '<div class="pl-title">Today’s matches</div>' + others.map(match => {
                const {home, away, status, date} = match;
                const live = status.state === 'in';
                const label = this.matchLabel(status, date);
                const score = live || status.completed ? `${home.score}–${away.score}` : 'vs';
                return `<div class="pl-match">
                    <span>${this.escape(home.team.abbreviation)}</span>
                    <strong>${this.escape(score)}</strong>
                    <span>${this.escape(away.team.abbreviation)}</span>
                    <span class="pl-status${live ? ' pl-live' : ''}">${this.escape(label)}</span>
                </div>`;
            }).join('') + '</div>';
        }
        if (!this.entries) return warning || '<div class="standings-loading">Loading standings…</div>';
        return warning + `
            <div class="standings-header">
                <span>Live table</span><span class="standings-points-header">Pts</span>
            </div>` + this.rows.map((team, i) => `
            <div class="standings-row">
                <div class="standings-team">
                    <span class="pl-rank">${i + 1}</span>
                    <span class="standings-name">${this.escape(team.name)}</span>
                    ${team.live ? '<span class="pl-live">●</span>' : ''}
                </div>
                <div class="standings-points">${team.points}</div>
            </div>`).join('');
    }
}
