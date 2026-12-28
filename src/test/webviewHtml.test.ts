import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import { escapeHtml } from '../ui/webviewHtml.js';

describe('webviewHtml', () => {
  it('escapes HTML special characters in interpolated titles and attributes', () => {
    expect(escapeHtml(`<script>alert("x'y"&1)</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&#39;y&quot;&amp;1)&lt;/script&gt;'
    );
  });
});
