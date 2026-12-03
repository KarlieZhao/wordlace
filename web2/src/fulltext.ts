import type { FocusInfo, WordVecRenderer } from "./wordvecrenderer";

const CLS = {
  key: "key-word",
  connected: "connected-words",
  sentence: "highlighted-sentence",
} as const;

const AUTOPLAY_BASE_MS = 800;
const AUTOPLAY_PER_TOKEN_MS = 400;
const autoplayDelay = (tokenCount: number) => AUTOPLAY_BASE_MS + AUTOPLAY_PER_TOKEN_MS * tokenCount;

interface TokenData {
  tok: string[][];
  [key: string]: any;
}

interface TokenEntry {
  token: number;
  sentence: number;
  line: number;
  localToken: number;
  localSentence: number;
  span: HTMLElement;
  sentenceDiv: HTMLElement;
}

interface LineInfo {
  content: TokenData;
  tokenBase: number; // global index of this line's first token
  tokenCount: number;
}

type RoleMap = { readonly [index: number]: string | null | undefined };

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

class Highlighter {
  private key: HTMLElement[] = [];
  private connected: HTMLElement[] = [];
  private sentenceSpans: HTMLElement[] = [];
  private sentenceDiv: HTMLDivElement | null = null;

  setFocus(key: HTMLElement[], connected: HTMLElement[], sentenceDiv: HTMLDivElement | null): void {
    this.clearAll();
    this.key = key;
    this.connected = connected;
    key.forEach((span) => span.classList.add(CLS.key));
    connected.forEach((span) => span.classList.add(CLS.connected));
    if (sentenceDiv) this.markSentence(sentenceDiv);
  }

  hoverSentence(sentenceDiv: HTMLDivElement): void {
    this.clearKey();
    this.clearSentence();
    this.markSentence(sentenceDiv);
  }

  clearAll(): void {
    this.clearKey();
    this.clearSentence();
    this.clearConnected();
  }

  private markSentence(sentenceDiv: HTMLDivElement): void {
    sentenceDiv.classList.add("highlight-sentence");
    this.sentenceDiv = sentenceDiv;
    this.sentenceSpans = [...sentenceDiv.querySelectorAll<HTMLElement>("span")];
    this.sentenceSpans.forEach((span) => span.classList.add(CLS.sentence));
  }

  private clearKey(): void {
    this.key.forEach((span) => span.classList.remove(CLS.key));
    this.key = [];
  }

  private clearSentence(): void {
    this.sentenceDiv?.classList.remove("highlight-sentence");
    this.sentenceSpans.forEach((span) => span.classList.remove(CLS.sentence));
    this.sentenceSpans = [];
  }

  private clearConnected(): void {
    this.connected.forEach((span) => span.classList.remove(CLS.connected));
    this.connected = [];
  }
}

// ---------------------------------------------------------------------------
// autoplay
// ---------------------------------------------------------------------------
class Autoplayer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private position = 0;
  length!: () => number;
  /** Shows the step starting at `index`; returns the (exclusive) token index where it ends, or null to stop. */
  show!: (index: number) => number | null;
  /** `wasPlaying` is true when a running autoplay was actually halted (or finished). */
  onStop!: (wasPlaying: boolean) => void;

  constructor(length: () => number, show: (index: number) => number | null, onStop: (wasPlaying: boolean) => void) {
    this.length = length;
    this.show = show;
    this.onStop = onStop;
  }

  get isPlaying(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.isPlaying) return;
    if (this.position >= this.length()) this.position = 0;
    this.tick();
  }

  stop(): void {
    const wasPlaying = this.isPlaying;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.onStop(wasPlaying);
  }

  seek(index: number): void {
    this.position = index;
  }

  private tick = (): void => {
    if (this.position >= this.length()) {
      this.position = 0;
      this.stop();
      return;
    }

    const end = this.show(this.position);
    if (end === null) {
      this.stop();
      return;
    }

    const tokenCount = Math.max(1, end - this.position);
    this.position = end;
    this.timer = setTimeout(this.tick, autoplayDelay(tokenCount));
  };
}

// ---------------------------------------------------------------------------
// full text view
// ---------------------------------------------------------------------------
export class FullTextPanel {
  private renderer: WordVecRenderer | null = null;
  private entries: TokenEntry[] = [];
  private lines: LineInfo[] = [];
  private activeLine = -1; // the line the renderer is currently initialised with
  private sentenceCount = 0;
  private readonly highlighter = new Highlighter();
  private readonly autoplayer: Autoplayer;
  private container: HTMLElement;
  private parent: HTMLDivElement;
  private containerBbox: { top: number } = { top: 0 };
  private readonly isCenterCollapsed: () => boolean;

  constructor(container: HTMLElement, isCenterCollapsed: () => boolean, onAutoplayStopped: () => void) {
    this.autoplayer = new Autoplayer(
      () => this.entries.length,
      (index) => this.playEntry(index),
      (wasPlaying) => {
        // autoplay finished or was paused: let the held note fade out
        if (wasPlaying) this.renderer?.releaseAudio();
        onAutoplayStopped();
      },
    );
    this.container = container;
    this.isCenterCollapsed = isCenterCollapsed;
    container.addEventListener("pointerover", this.onPointerOver);
    container.addEventListener("click", this.onClick);
    this.parent = document.querySelector(".fulltext-scroll-container") as HTMLDivElement;
    this.containerBbox = this.parent.getBoundingClientRect();
  }

  // ----- setup -----

  attach(renderer: WordVecRenderer): void {
    this.renderer = renderer;
  }

  // ----- content -----
  private addLine(content: TokenData): void {
    const line = this.lines.length;
    const tokenBase = this.entries.length;
    const sentenceBase = this.sentenceCount;

    let offset = tokenBase;
    const html = content.tok
      .map((words, i) => {
        const spans = words
          .map((word, j) => `<span data-token="${offset + j}">${escapeHtml(word)}</span>`)
          .join(" ");
        offset += words.length;
        return `<div class="full-sentence" data-sentence="${sentenceBase + i}">${spans}</div>`;
      })
      .join("");

    this.container.insertAdjacentHTML("beforeend", html);

    const divs = Array.from(this.container.querySelectorAll<HTMLElement>("div.full-sentence")).slice(sentenceBase);
    for (const sentenceDiv of divs) {
      const sentence = Number(sentenceDiv.dataset.sentence);
      sentenceDiv.querySelectorAll<HTMLElement>("span[data-token]").forEach((span) => {
        const token = Number(span.dataset.token);
        this.entries[token] = {
          token,
          sentence,
          line,
          localToken: token - tokenBase,
          localSentence: sentence - sentenceBase,
          span,
          sentenceDiv,
        };
      });
    }

    this.sentenceCount += content.tok.length;
    this.lines.push({ content, tokenBase, tokenCount: offset - tokenBase });
  }

  private activate(line: number): void {
    const renderer = this.renderer;
    const info = this.lines[line];
    if (!renderer || !info || line === this.activeLine) return;

    this.activeLine = line; // set first: callbacks fired during init must map with the new base
    this.highlighter.clearAll();
    renderer.init(info.content);
    this.applyRolesToLine(info, renderer.tokenRoles);
  }

  /** Replace everything */
  populate(data: TokenData): void {
    this.autoplayer.stop();
    this.autoplayer.seek(0);
    this.highlighter.clearAll();

    this.container.innerHTML = "";
    this.entries = [];
    this.lines = [];
    this.activeLine = -1;
    this.sentenceCount = 0;

    this.addLine(data);
    this.activate(0);
  }

  /** add a new line below the existing ones */
  append(data: TokenData): void {
    if (!this.hasContent()) {
      this.populate(data);
      return;
    }
    this.addLine(data);
    this.activate(this.lines.length - 1);
    this.parent.scrollTo({ top: this.parent.scrollHeight, behavior: "smooth" });
  }

  hasContent(): boolean {
    return this.entries.length > 0;
  }

  // ----- autoplay -----
  isAutoPlaying() {
    return this.autoplayer?.isPlaying || false;
  }
  startAutoplay(): void {
    this.autoplayer.start();
  }

  pauseAutoplay(): void {
    this.autoplayer.stop();
  }

  // ----- styling -----

  resetHighlight(): void {
    this.highlighter.clearAll();
  }

  setRoleColoring(enabled: boolean): void {
    this.container.classList.toggle("wv-roles", enabled);
  }

  private applyRolesToLine(info: LineInfo, roles: RoleMap): void {
    for (let i = 0; i < info.tokenCount; i++) {
      const entry = this.entries[info.tokenBase + i];
      if (!entry) continue;
      const role = roles[i];
      if (role) entry.span.dataset.role = role;
      else delete entry.span.dataset.role;
    }
  }

  private clearRolesOfLine(info: LineInfo): void {
    for (let i = 0; i < info.tokenCount; i++) {
      delete this.entries[info.tokenBase + i]?.span.dataset.role;
    }
  }

  applyRoles(roles: RoleMap): void {
    const active = this.lines[this.activeLine];
    if (!active) return;
    this.lines.forEach((info, i) => {
      if (i !== this.activeLine) this.clearRolesOfLine(info);
    });
    this.applyRolesToLine(active, roles);
  }

  highlightFocus = (focus: FocusInfo | null): void => {
    if (!focus) {
      this.highlighter.clearAll();
      return;
    }
    const base = this.lines[this.activeLine]?.tokenBase ?? 0;

    const firstKey = focus.key.values().next().value as number | undefined;
    const sentenceDiv =
      firstKey === undefined ? null : ((this.entries[base + firstKey]?.sentenceDiv as HTMLDivElement) ?? null);
    const keys = this.spansOf(focus.key, base);
    this.highlighter.setFocus(keys, this.spansOf(focus.connected, base), sentenceDiv);

    if (!this.isCenterCollapsed() && keys.length > 0) {
      const elBbox = keys[0].getBoundingClientRect();
      const relativeTop = elBbox.top - this.containerBbox.top + this.parent.scrollTop;
      const targetTop = relativeTop - this.parent.clientHeight / 2 + elBbox.height / 2;
      this.parent.scrollTo({ top: targetTop, behavior: "smooth" });
    }
  };

  private spansOf(indices: ReadonlySet<number>, base: number): HTMLElement[] {
    const spans: HTMLElement[] = [];
    indices.forEach((i) => {
      const entry = this.entries[base + i];
      if (entry) spans.push(entry.span);
    });
    return spans;
  }

  private showSentence(entry: TokenEntry): void {
    const renderer = this.renderer;
    if (!renderer) return;

    this.activate(entry.line);
    if (entry.localSentence !== renderer.currentSentence) {
      renderer.setFocusNode(null);
      renderer.render(entry.localSentence);
    }
    this.highlighter.hoverSentence(entry.sentenceDiv as HTMLDivElement);
  }

  private showToken(entry: TokenEntry): void {
    const renderer = this.renderer;
    if (!renderer) return;

    this.activate(entry.line);
    if (entry.localSentence !== renderer.currentSentence) {
      renderer.render(entry.localSentence);
    }
    renderer.hoverToken(entry.localToken)

  }

  private segmentEnd(entry: TokenEntry): number {
    const renderer = this.renderer;
    if (!renderer || !renderer.srlEnabled) return entry.token + 1;
    this.activate(entry.line); // segmentRange reads the active line's data
    return this.lines[entry.line].tokenBase + renderer.segmentRange(entry.localToken)[1];
  }

  private playEntry(index: number): number | null {
    const entry = this.entries[index];
    if (!entry || !this.renderer || this.renderer.lockedTokenIndex !== null) return null;
    this.showToken(entry); // hoverToken maps the token to its node, which highlights the whole segment
    return this.segmentEnd(entry);
  }

  private pauseAt(entry: TokenEntry): void {
    this.autoplayer.stop();
    this.autoplayer.seek(this.segmentEnd(entry)); // resume at the next segment, not mid-segment
  }

  private entryFromEvent(event: Event): TokenEntry | null {
    if (!(event.target instanceof Element)) return null;
    const span = event.target.closest<HTMLElement>("span[data-token]");
    if (!span || !this.container.contains(span)) return null;
    return this.entries[Number(span.dataset.token)] ?? null;
  }

  private onPointerOver = (event: PointerEvent): void => {
    if (!this.renderer || this.renderer.lockedTokenIndex !== null) return;

    const entry = this.entryFromEvent(event);
    if (entry === null) return;

    this.pauseAt(entry);

    if (this.isCenterCollapsed()) {
      this.showToken(entry); // center hidden: show the single token
    } else {
      this.showSentence(entry); // center visible: just show the whole sentence
    }
  };

  private onClick = (event: MouseEvent): void => {
    const renderer = this.renderer;
    const entry = this.entryFromEvent(event);
    if (!renderer || !entry) return;

    this.pauseAt(entry);

    this.activate(entry.line);
    if (entry.localSentence !== renderer.currentSentence) {
      renderer.render(entry.localSentence);
    }
    renderer.onClickToken(entry.localToken);
  };
}