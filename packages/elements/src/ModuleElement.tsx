// The base of the AI Connect elements: an open shadow root holding the modules' stylesheet and a
// React root, drawn again whenever an observed attribute or the `tools` property changes. The shadow
// root keeps the page's own element styles out of the module, while the page's --aic-* tokens reach
// in by inheritance. The `approval` property takes a whole approval policy, with rules whose `when` is a function,
// and wins over the `approval` attribute, which takes a mode alone. A child the page gives `slot="footer"` is drawn
// at the module's foot, under the question box, with the page's own styles, before the TensorPass credit the
// `credit` attribute draws.
// Every element of the page shares one connection to the visitor's AI.

import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type { ApprovalSetting, ToolSource, VerifyAction } from '@tensorpass/aiconnect';
import { AiConnectProvider } from '@tensorpass/aiconnect-react';
import type { AiModuleProps } from '@tensorpass/aiconnect-react';
import moduleStyles from '@tensorpass/aiconnect-react/styles.css';
import hostStyles from './host.css';
import { elementProps, localeOf } from './moduleAttributes.ts';
import { MOUNT_CLASS } from './mount.ts';
import { pageClient } from './pageClient.ts';
import { addPageTokens } from './pageTokens.ts';

// The props every element gives its module: its attributes, the `tools` and `approval` properties and its footer.
export type SharedProps = AiModuleProps;

// The properties a page may set before this script defines the element, which the element then takes over.
const PROPERTIES = ['tools', 'approval', 'verifyAction'] as const;

export abstract class ModuleElement extends HTMLElement {
  #root: Root | null = null;
  #tools: ToolSource | undefined;
  #approval: ApprovalSetting | undefined;
  #verifyAction: VerifyAction | undefined;
  readonly #mount: HTMLDivElement;
  // Draws the module again when the page adds or removes its footer child.
  readonly #children = new MutationObserver(() => this.render());

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `${moduleStyles}\n${hostStyles}`;
    this.#mount = document.createElement('div');
    this.#mount.className = MOUNT_CLASS;
    shadow.append(style, this.#mount);
  }

  // The site's tools as an object with `listTools` and `callTool`, for a page without an MCP server.
  get tools(): ToolSource | undefined {
    return this.#tools;
  }

  set tools(source: ToolSource | undefined) {
    this.#tools = source;
    this.render();
  }

  // The approval policy of the site's tools, such as `{ mode: 'auto', rules: [{ tool: 'refund_*', effect: 'ask' }] }`.
  get approval(): ApprovalSetting | undefined {
    return this.#approval;
  }

  set approval(setting: ApprovalSetting | undefined) {
    this.#approval = setting;
    this.render();
  }

  // Runs the site's own second factor for a call whose rule asks for `verify`, and resolves to its proof.
  get verifyAction(): VerifyAction | undefined {
    return this.#verifyAction;
  }

  set verifyAction(verify: VerifyAction | undefined) {
    this.#verifyAction = verify;
    this.render();
  }

  connectedCallback(): void {
    // A page that set a property before this script defined the element left it on the element itself.
    for (const name of PROPERTIES) {
      if (Object.hasOwn(this, name)) {
        const value: unknown = this[name];
        delete (this as Partial<Record<typeof name, unknown>>)[name];
        Object.assign(this, { [name]: value });
      }
    }
    addPageTokens();
    this.#root ??= createRoot(this.#mount);
    this.#children.observe(this, { childList: true });
    this.render();
  }

  disconnectedCallback(): void {
    this.#children.disconnect();
    this.#root?.unmount();
    this.#root = null;
  }

  attributeChangedCallback(): void {
    this.render();
  }

  protected abstract module(props: SharedProps): ReactNode;

  // The page's own line for the module's foot, when the page gives a child with `slot="footer"`.
  #footer(): ReactNode {
    return this.querySelector(':scope > [slot="footer"]') ? <slot name="footer" /> : undefined;
  }

  #props(): SharedProps {
    return elementProps(this, {
      tools: this.#tools, approval: this.#approval, verifyAction: this.#verifyAction, footer: this.#footer(),
    });
  }

  protected render(): void {
    this.#root?.render(
      <AiConnectProvider client={pageClient(this)} locale={localeOf(this)}>
        {this.module(this.#props())}
      </AiConnectProvider>,
    );
  }
}
