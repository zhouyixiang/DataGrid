import { createSignal, For, Show } from 'solid-js';
import type { ExplainPlanData, ExplainPlanNode } from '../../../shared/models.js';

export interface ExplainPlanViewProps {
  plan: ExplainPlanData;
  durationMs?: number;
  onCopyText?: (text: string) => Promise<void>;
}

function accessTypeClass(accessType: string | undefined): string {
  const t = (accessType ?? '').toUpperCase();
  if (t === 'ALL') return 'bad';
  if (t === 'INDEX') return 'warn';
  if (['CONST', 'EQ_REF', 'REF', 'RANGE', 'UNIQUE_SUBQUERY', 'INDEX_SUBQUERY', 'SYSTEM'].includes(t)) {
    return 'good';
  }
  return '';
}

function PlanNodeCard(props: { node: ExplainPlanNode; depth: number }) {
  return (
    <div class={`dg-explain-node ${props.depth > 0 ? 'nested' : ''}`}>
      <div class="dg-explain-card">
        <div class="dg-explain-card-head">
          <strong>{props.node.operation}</strong>
          <Show when={props.node.alias && props.node.alias !== props.node.table}>
            <span class="dg-meta">AS {props.node.alias}</span>
          </Show>
          <Show when={props.node.accessType}>
            <span class={`dg-explain-pill ${accessTypeClass(props.node.accessType)}`}>
              {props.node.accessType!.toUpperCase()}
            </span>
          </Show>
          <Show when={props.node.cost !== undefined}>
            <span class="dg-meta">cost: {props.node.cost}</span>
          </Show>
        </div>

        <Show
          when={
            props.node.key ||
            props.node.possibleKeys?.length ||
            props.node.rowsExamined !== undefined ||
            props.node.filtered !== undefined ||
            props.node.keyLength
          }
        >
          <div class="dg-explain-metrics">
            <Show when={props.node.key}>
              <span>
                Key: <code>{props.node.key}</code>
                {props.node.keyLength ? ` (${props.node.keyLength}B)` : ''}
              </span>
            </Show>
            <Show when={!props.node.key && props.node.possibleKeys?.length}>
              <span>
                Possible keys: <code>{props.node.possibleKeys!.join(', ')}</code>
              </span>
            </Show>
            <Show when={props.node.rowsExamined !== undefined}>
              <span>Rows: {props.node.rowsExamined!.toLocaleString()}</span>
            </Show>
            <Show when={props.node.filtered !== undefined}>
              <span>Filtered: {props.node.filtered}%</span>
            </Show>
          </div>
        </Show>

        <Show when={props.node.attachedCondition}>
          <div class="dg-explain-cond">
            Condition: <code>{props.node.attachedCondition}</code>
          </div>
        </Show>

        <Show when={props.node.warnings.length > 0}>
          <div class="dg-badge-list">
            <For each={props.node.warnings}>
              {(w) => (
                <span
                  class={`dg-explain-pill ${w === 'Full Table Scan' ? 'bad' : 'warn'}`}
                >
                  ⚠ {w}
                </span>
              )}
            </For>
          </div>
        </Show>
      </div>

      <Show when={props.node.children.length > 0}>
        <div class="dg-explain-children">
          <For each={props.node.children}>
            {(child) => <PlanNodeCard node={child} depth={props.depth + 1} />}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function ExplainPlanView(props: ExplainPlanViewProps) {
  const [viewMode, setViewMode] = createSignal<'visual' | 'raw'>(
    props.plan.format === 'json' && props.plan.root ? 'visual' : 'raw'
  );
  const [copied, setCopied] = createSignal(false);

  const handleCopy = async () => {
    try {
      if (props.onCopyText) {
        await props.onCopyText(props.plan.raw);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(props.plan.raw);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore copy failure
    }
  };

  return (
    <div class="dg-root">
      <div class="dg-toolbar">
        <strong>{props.plan.format === 'tree' ? 'EXPLAIN ANALYZE' : 'EXPLAIN Plan'}</strong>
        <Show when={props.plan.queryCost !== undefined}>
          <span class="dg-explain-pill">Total Cost: {props.plan.queryCost}</span>
        </Show>
        <Show when={props.durationMs !== undefined}>
          <span class="dg-meta">{props.durationMs} ms</span>
        </Show>
        <div class="dg-toolbar-spacer" />
        <Show when={props.plan.root}>
          <div class="dg-toolbar-group">
            <button
              type="button"
              class={`dg-tool-btn ${viewMode() === 'visual' ? 'active' : ''}`}
              onClick={() => setViewMode('visual')}
            >
              Visual Tree
            </button>
            <button
              type="button"
              class={`dg-tool-btn ${viewMode() === 'raw' ? 'active' : ''}`}
              onClick={() => setViewMode('raw')}
            >
              Raw JSON
            </button>
          </div>
        </Show>
        <button type="button" class="dg-tool-btn" onClick={() => void handleCopy()}>
          {copied() ? 'Copied' : 'Copy Raw'}
        </button>
      </div>

      <div class="dg-explain-scroll">
        <Show
          when={viewMode() === 'visual' && props.plan.root}
          fallback={
            <pre class="dg-code-preview" style={{ 'max-height': 'none' }}>
              {props.plan.raw}
            </pre>
          }
        >
          {(root) => <PlanNodeCard node={root()} depth={0} />}
        </Show>
      </div>
    </div>
  );
}
