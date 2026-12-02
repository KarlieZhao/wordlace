import { WordVecRenderer } from "./wordvecrenderer";
import { FullTextPanel } from "./fulltext";
import type { LinkageMode } from "./audio";

const API_URL: string = import.meta.env?.VITE_API_URL ?? "http://localhost:1234";

interface PoemResult {
  title: string;
  author: string;
  content: any;
}

const history: PoemResult[] = [];
let poemIndex = 0;

// ================ DOM ====================

function query<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`Missing element: ${selector}`);
  return el;
}

const main = query<HTMLElement>(document, ".main-container");
const controls = query<HTMLDivElement>(document, ".bottom-bar");

const fulltextContainer = query<HTMLDivElement>(document, "#full-text");
const collapseButton = query<HTMLDivElement>(main, "#collapse-button");
const centerContainer = query<HTMLDivElement>(main, ".right-section-container");
const centerContent = query<HTMLDivElement>(main, ".right-section");
const autoPlay = query<HTMLInputElement>(main, "#play-toggle-input");

const inputForm = query<HTMLFormElement>(main, "#poem-input-form");
const textInput = query<HTMLTextAreaElement>(main, "#text-input");
const analyzeButton = query<HTMLButtonElement>(main, "#analyze-button");
const inputStatus = query<HTMLDivElement>(main, "#input-status");

const srlRadio = query<HTMLInputElement>(controls, "#srl-toggle-input");
const wordRadio = query<HTMLInputElement>(controls, "#srl-toggle-input-word");
const colorCodeByRole = query<HTMLInputElement>(controls, "#color-toggle-input");
const colorLabel = query<HTMLSpanElement>(controls, "#color-option");
const soundSwitch = query<HTMLInputElement>(controls, "#sound-toggle-input");
const soundSvg = query<HTMLSpanElement>(controls, "#sound-icon");
const mutedSvg = query<HTMLSpanElement>(controls, "#muted-icon");

const soundOptions = controls.querySelector(".sound-modes") as HTMLDivElement;
const modeRadios = soundOptions.querySelectorAll("input");

const leftPanel = new FullTextPanel(
  fulltextContainer,
  () => centerIsCollapsed,
  () => {
    autoPlay.checked = false;
  },
);
export const renderer = new WordVecRenderer(leftPanel.highlightFocus, () => leftPanel.isAutoPlaying());
leftPanel.attach(renderer);

// ================ CENTER PANEL COLLAPSE ====================

export let centerIsCollapsed = false;
let audioUnlocked = false;
function collapseCenter(): void {
  centerIsCollapsed = true;
  main.classList.add("center-collapsed");
  setTimeout(() => {
    centerContent.classList.add("disabled");
    centerContainer.classList.add("disabled");
    centerContainer.style.pointerEvents = "all";
  }, 450);
}

function expandCenter(): void {
  if (!centerIsCollapsed) return;
  centerIsCollapsed = !centerIsCollapsed;
  main.classList.remove("center-collapsed");
  setTimeout(() => {
    centerContent.classList.remove("disabled");
    centerContainer.classList.remove("disabled");
  }, 400);
}

function textToPoems(text: string) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  return [{ title: "", author: "", paragraphs: lines }];
}

async function analyze(text: string): Promise<PoemResult> {
  const poems = textToPoems(text);
  if (poems.length === 0) throw new Error("Enter at least one line of text.");

  let res: Response;
  try {
    res = await fetch(`${API_URL}/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(poems),
    });
  } catch {
    throw new Error(`Can't reach the server at ${API_URL}. Is it running?`);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Server error ${res.status}. ${detail}`.trim());
  }

  const result: PoemResult[] = await res.json();
  if (!result.length) throw new Error("The server returned no results.");
  return result[0];
}

function setStatus(message: string, isError = false): void {
  inputStatus.textContent = message;
  inputStatus.classList.toggle("error", isError);
}

async function submitText(): Promise<void> {
  const text = textInput.value;
  analyzeButton.disabled = true;
  analyzeButton.textContent = "Parsing...";
  setStatus("");

  try {
    const start = performance.now();
    const poem = await analyze(text);
    history.push(poem);
    poemIndex = history.length - 1;
    showPoem(true); 
    console.log(`Parsed in ${((performance.now() - start) / 1000).toFixed(1)}s.`);
    // setStatus(`Done in ${((performance.now() - start) / 1000).toFixed(1)}s.`);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), true);
  } finally {
    analyzeButton.disabled = false;
    analyzeButton.textContent = "Parse";
  }
}

// ================ LISTENERS ====================

function addListeners() {
  inputForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitText();
  });

  // Ctrl/Cmd+Enter submits from inside the textarea.
  textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      //&& (e.ctrlKey || e.metaKey)
      e.preventDefault();
      inputForm.requestSubmit();
      textInput.value = "";
    }
  });

  const expandSvg = collapseButton.querySelector("#expand-svg");
  const collapseSvg = collapseButton.querySelector("#collapse-svg");
  collapseButton.addEventListener("click", (e) => {
    e.stopPropagation();
    if (centerIsCollapsed) {
      expandCenter();
    } else {
      collapseCenter();
    }
    expandSvg?.classList.toggle("hidden", centerIsCollapsed);
    collapseSvg?.classList.toggle("hidden", !centerIsCollapsed);
  });
  centerContainer.addEventListener("click", expandCenter);

  // ================ CONTROLS ====================

  [srlRadio, wordRadio].forEach((radio) =>
    radio.addEventListener("change", () => {
      leftPanel.resetHighlight();
      void renderer.setUseSrl(srlRadio.checked).then(() => {
        leftPanel.applyRoles(renderer.tokenRoles);
      });
    }),
  );

  autoPlay.addEventListener("change", (e) => {
    e.stopPropagation();
    if (autoPlay.checked) {
      if (!audioUnlocked) renderer.unlockAudio();
      leftPanel.startAutoplay();
    } else {
      leftPanel.pauseAutoplay();
    }
  });

  colorCodeByRole.addEventListener("change", () => {
    const coloring = colorCodeByRole.checked;
    colorLabel.textContent = coloring ? "semantic role" : "none";
    renderer.setColorByRole(coloring);
    leftPanel.setRoleColoring(coloring);
  });

  soundSwitch.addEventListener("change", () => {
    renderer.setAudioEnabled(soundSwitch.checked);
    soundSvg.classList.toggle("hidden", !soundSwitch.checked);
    mutedSvg.classList.toggle("hidden", soundSwitch.checked);
  });

  modeRadios.forEach((radio) => {
    radio.addEventListener("change", () => {
      renderer.setAudioMode(Number(radio.value) as LinkageMode);
    });
  });
}

// =====================

function init(): void {
  addListeners();
  textInput.focus();
}


function showPoem(append = false) {
  const thePoem = history[poemIndex];
  if (!thePoem) return;

  // Stop any autoplay
  if (autoPlay.checked) {
    autoPlay.checked = false;
    leftPanel.pauseAutoplay();
  }

  const raw = thePoem.content;

  if (append && leftPanel.hasContent()) {
    leftPanel.append(raw);
  } else {
    const titleH1 = document.querySelector("#poem-title") as HTMLElement;
    const authorH2 = document.querySelector("#poem-author") as HTMLElement;
    titleH1.textContent = thePoem.title;
    authorH2.textContent = thePoem.author;
    leftPanel.populate(raw);
  }
}

init();