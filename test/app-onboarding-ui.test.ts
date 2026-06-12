import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PUBLIC_HUB_URL,
  DEFAULT_PUBLIC_REPO_URL,
} from "../app/src/app-config.js";
import {
  renderDemoSettings,
  renderHubSettings,
  renderOnboarding,
} from "../app/src/onboarding-ui.js";
import type { HubPairing } from "../app/src/pairing.js";
import { buildSetupPrompt } from "../app/src/setup-prompt.js";

const PAIRING: HubPairing = {
  v: 2,
  hubUrl: "https://hub.example.test/ws",
  pairId: Buffer.alloc(16, 4).toString("base64url"),
  e2eKey: Buffer.alloc(32, 5).toString("base64url"),
};

test("renderOnboarding shows setup prompt, copy action, pairing input, and connect callback", async () => {
  const dom = installFakeDom();
  const root = dom.document.createElement("div");
  const pairInputs: string[] = [];
  let demoStarted = false;
  const setupPrompt = {
    repoUrl: "https://github.com/example/openclaw-hud-relay",
    hubUrl: "wss://hub.example.test/hub",
  };

  renderOnboarding(root as unknown as HTMLElement, {
    setupPrompt,
    async onPair(input) {
      pairInputs.push(input);
    },
    async onClear() {
      throw new Error("clear should not run");
    },
    async onDemo() {
      demoStarted = true;
    },
  });

  assert.match(root.textContent, /OpenClaw HUD/);
  assert.match(root.textContent, /Setup prompt/);
  assert.match(root.textContent, /Copy prompt/);
  assert.match(root.textContent, /Pairing string/);
  assert.match(root.textContent, /Try demo \/ デモを試す/);
  assert.equal(dom.findReadOnlyTextarea(root).value, buildSetupPrompt("ja", setupPrompt));

  dom.clickButton(root, "Copy prompt");
  await dom.flush();
  assert.deepEqual(dom.clipboardWrites, [buildSetupPrompt("ja", setupPrompt)]);

  dom.clickButton(root, "EN");
  assert.equal(dom.findReadOnlyTextarea(root).value, buildSetupPrompt("en", setupPrompt));
  dom.clickButton(root, "Copy prompt");
  await dom.flush();
  assert.deepEqual(dom.clipboardWrites.at(-1), buildSetupPrompt("en", setupPrompt));

  const pairingInput = dom.findTextareaByPlaceholder(root, "Paste v2 pairing string");
  pairingInput.value = "pairing-token";
  dom.clickButton(root, "Connect");
  await dom.flush();

  assert.deepEqual(pairInputs, ["pairing-token"]);

  dom.clickButton(root, "Try demo / デモを試す");
  await dom.flush();
  assert.equal(demoStarted, true);
});

test("renderHubSettings redacts pairing details and supports re-pair and clear actions", async () => {
  const dom = installFakeDom();
  const root = dom.document.createElement("div");
  let cleared = false;

  renderHubSettings(root as unknown as HTMLElement, PAIRING, {
    setupPrompt: {
      repoUrl: DEFAULT_PUBLIC_REPO_URL,
      hubUrl: DEFAULT_PUBLIC_HUB_URL,
    },
    async onPair() {
      throw new Error("pair should not run before form submit");
    },
    async onClear() {
      cleared = true;
    },
  });

  assert.match(root.textContent, /Connected/);
  assert.match(root.textContent, /hub.example.test/);
  assert.equal(root.textContent.includes(PAIRING.e2eKey), false);
  assert.equal(root.textContent.includes(PAIRING.pairId), false);

  dom.clickButton(root, "Re-pair");
  assert.match(root.textContent, /Save new pairing/);
  assert.match(root.textContent, /Cancel/);
  assert.equal(dom.findReadOnlyTextarea(root).value, buildSetupPrompt("ja", {
    repoUrl: DEFAULT_PUBLIC_REPO_URL,
    hubUrl: DEFAULT_PUBLIC_HUB_URL,
  }));

  renderHubSettings(root as unknown as HTMLElement, PAIRING, {
    setupPrompt: {
      repoUrl: DEFAULT_PUBLIC_REPO_URL,
      hubUrl: DEFAULT_PUBLIC_HUB_URL,
    },
    async onPair() {},
    async onClear() {
      cleared = true;
    },
  });
  dom.clickButton(root, "Clear pairing");
  await dom.flush();
  assert.equal(cleared, true);
});

test("renderOnboarding copies default public setup prompt when public URLs are not configured", async () => {
  const dom = installFakeDom();
  const root = dom.document.createElement("div");
  const setupPrompt = {
    repoUrl: DEFAULT_PUBLIC_REPO_URL,
    hubUrl: DEFAULT_PUBLIC_HUB_URL,
  };

  renderOnboarding(root as unknown as HTMLElement, {
    setupPrompt,
    async onPair() {},
    async onClear() {},
  });

  const expectedPrompt = buildSetupPrompt("ja", setupPrompt);
  assert.equal(dom.findReadOnlyTextarea(root).value, expectedPrompt);
  assert.match(expectedPrompt, /https:\/\/github\.com\/MaururuTakumi\/openclaw-hud-relay/);
  assert.match(expectedPrompt, /wss:\/\/hub\.example\.com\/hub/);

  dom.clickButton(root, "Copy prompt");
  await dom.flush();
  assert.deepEqual(dom.clipboardWrites, [expectedPrompt]);
});

test("renderDemoSettings exits back to onboarding through callback", async () => {
  const dom = installFakeDom();
  const root = dom.document.createElement("div");
  const setupPrompt = {
    repoUrl: DEFAULT_PUBLIC_REPO_URL,
    hubUrl: DEFAULT_PUBLIC_HUB_URL,
  };

  renderDemoSettings(root as unknown as HTMLElement, {
    async onExitDemo() {
      renderOnboarding(root as unknown as HTMLElement, {
        setupPrompt,
        async onPair() {},
        async onClear() {},
        async onDemo() {},
      });
    },
  });

  assert.match(root.textContent, /Demo mode is active/);
  assert.match(root.textContent, /Exit demo/);

  dom.clickButton(root, "Exit demo");
  await dom.flush();

  assert.match(root.textContent, /Setup prompt/);
  assert.match(root.textContent, /Try demo \/ デモを試す/);
});

function installFakeDom(): FakeDom {
  const previousDocument = globalThis.document;
  const previousNavigator = globalThis.navigator;
  const previousWindow = globalThis.window;
  const document = new FakeDocument();
  const clipboardWrites: string[] = [];

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: document,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        async writeText(text: string): Promise<void> {
          clipboardWrites.push(text);
        },
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { setTimeout },
  });

  test.after(() => {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
  });

  return {
    clipboardWrites,
    document,
    clickButton(root, label) {
      const button = findElement(root, (element) => element.tagName === "button" && element.textContent === label);
      assert.ok(button, `button not found: ${label}`);
      button.dispatch("click");
    },
    findTextareaByPlaceholder(root, placeholder) {
      const textarea = findElement(root, (element) => (
        element.tagName === "textarea" && element.placeholder === placeholder
      ));
      assert.ok(textarea, `textarea not found: ${placeholder}`);
      return textarea;
    },
    findReadOnlyTextarea(root) {
      const textarea = findElement(root, (element) => element.tagName === "textarea" && element.readOnly);
      assert.ok(textarea, "read-only textarea not found");
      return textarea;
    },
    async flush() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

interface FakeDom {
  clipboardWrites: string[]
  document: FakeDocument
  clickButton(root: FakeElement, label: string): void
  findTextareaByPlaceholder(root: FakeElement, placeholder: string): FakeElement
  findReadOnlyTextarea(root: FakeElement): FakeElement
  flush(): Promise<void>
}

class FakeDocument {
  readonly body = new FakeElement("body");

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName);
  }
}

class FakeElement {
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<() => void>>();
  readonly style: Record<string, string> = {};
  className = "";
  type = "";
  value = "";
  placeholder = "";
  rows = 0;
  disabled = false;
  readOnly = false;
  autocomplete = "";
  spellcheck = true;
  private text = "";

  constructor(readonly tagName: string) {}

  get textContent(): string {
    return [this.text, ...this.children.map((child) => child.textContent)].join("");
  }

  set textContent(value: string | null) {
    this.text = value ?? "";
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children.splice(0, this.children.length, ...nodes);
    this.text = "";
  }

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener();
    }
  }

  select(): void {}

  remove(): void {}
}

function findElement(root: FakeElement, predicate: (element: FakeElement) => boolean): FakeElement | null {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const match = findElement(child, predicate);
    if (match) return match;
  }
  return null;
}
