/**
 * Shared blackboard: the swarm's in-memory note board. Extracted from the
 * Executor for cohesion and testability. Owns the notes array, the digest
 * cache, keyword search, and the eviction policy (keep decisions/conflicts
 * forever, cap the rest at 4000).
 *
 * The notes array is shared between a parent executor and its team children
 * (via the constructor reference), so notes posted in a team are visible to
 * the parent's digest immediately.
 */
import { clip, oneLine } from "./util";
import { SwarmEventType } from "./types";
import type { JournalLike } from "./journal";

export interface SwarmNote {
  taskId?: string;
  teamId?: string;
  key?: string;
  kind?: string;
  text: string;
  url?: string;
}

export class Blackboard {
  private bbCacheVersion = -1;
  private bbPinned: string[] = [];
  private bbRecent: string[] = [];

  constructor(
    public notes: SwarmNote[],
    private journal?: JournalLike,
    private teamId?: string,
  ) {}

  /**
   * Add a note with automatic eviction. Decisions and conflicts are never
   * trimmed (they anchor mission-wide coherence); everything else is capped at
   * 4000 entries. In-place splice for O(1) amortized eviction.
   */
  addNote(
    note: Omit<SwarmNote, "teamId"> & { teamId?: string },
    agentId?: string,
  ): void {
    const entry: SwarmNote = {
      taskId: note.taskId,
      teamId: note.teamId ?? this.teamId,
      key: note.key,
      kind: note.kind,
      text: note.text,
      url: note.url,
    };
    this.notes.push(entry);
    this.journal?.append("note.added", {
      taskId: note.taskId,
      agentId,
      key: note.key,
      kind: note.kind,
      url: note.url,
      text: clip(note.text, 1200),
      ...(entry.teamId ? { teamId: entry.teamId } : {}),
    });
    // Eviction: keep decisions/conflicts forever, cap the rest.
    if (this.notes.length > 4000) {
      const keep = (n: SwarmNote) => n.kind === "decision" || n.kind === "conflict";
      let pinnedCount = 0;
      for (const n of this.notes) if (keep(n)) pinnedCount++;
      let toDrop = this.notes.length - Math.max(pinnedCount, 4000);
      for (let i = 0; i < this.notes.length && toDrop > 0; ) {
        if (!keep(this.notes[i])) {
          this.notes.splice(i, 1);
          toDrop--;
        } else i++;
      }
    }
  }

  /**
   * A compact digest of the blackboard for the conductor's prompt. Decisions
   * and conflicts are always shown (pinned); everything else shows only its
   * recent tail (80 entries). Cached — rebuilt only when the note count changes.
   */
  digest(max = 1800): string {
    if (!this.notes.length) return "";
    if (this.bbCacheVersion !== this.notes.length) {
      const fmt = (n: SwarmNote) =>
        `\u2022 ${n.kind && n.kind !== "finding" ? `[${n.kind}] ` : ""}${n.key ? `[${n.key}] ` : ""}${oneLine(n.text, 160)}${n.url ? ` <${n.url}>` : ""}${n.taskId ? ` (${n.taskId})` : ""}`;
      this.bbPinned = [];
      const recent: string[] = [];
      for (const n of this.notes) {
        if (n.kind === "decision" || n.kind === "conflict") this.bbPinned.push(fmt(n));
        else recent.push(fmt(n));
      }
      this.bbRecent = recent.slice(-80);
      this.bbCacheVersion = this.notes.length;
    }
    const pinnedText = this.bbPinned.join("\n");
    let tail = this.bbRecent.join("\n");
    const budget = Math.max(400, max - pinnedText.length);
    if (tail.length > budget) tail = tail.slice(tail.length - budget);
    return [pinnedText, tail].filter(Boolean).join("\n");
  }

  /** Keyword search over all notes (not just the digest tail). */
  search(query: string): string {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return "empty query";
    const scored = this.notes
      .map((n) => {
        const hay = `${n.key ?? ""} ${n.kind ?? ""} ${n.text}`.toLowerCase();
        const score = terms.reduce((s, t) => s + (hay.includes(t) ? 1 : 0), 0);
        return { n, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
    if (!scored.length) return "no notes matched";
    return scored
      .map(({ n }) => `\u2022 ${n.kind ? `[${n.kind}] ` : ""}${n.key ? `[${n.key}] ` : ""}${clip(n.text, 400)}${n.taskId ? ` (${n.taskId})` : ""}`)
      .join("\n");
  }

  /** Release claims/locks held by a settled task. */
  releaseClaims(taskId: string, teamId?: string): void {
    for (let i = this.notes.length - 1; i >= 0; i--) {
      const n = this.notes[i];
      if ((n.kind === "claim" || n.kind === "lock") && n.taskId === taskId && n.teamId === (teamId ?? this.teamId)) {
        this.notes.splice(i, 1);
      }
    }
  }

  /** Release all claims held by a team (after the team ends). */
  releaseTeamClaims(teamId: string): void {
    for (let i = this.notes.length - 1; i >= 0; i--) {
      if (this.notes[i].kind === "claim" && this.notes[i].teamId === teamId) {
        this.notes.splice(i, 1);
      }
    }
  }
}
