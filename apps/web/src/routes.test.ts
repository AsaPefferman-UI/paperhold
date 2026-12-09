import { describe, expect, it } from 'vitest';
import { TOOL_ICONS } from './components/ToolIcon.tsx';
import { ROUTES } from './routes.tsx';
import { TOOL_GROUPS, TOOLS } from './tools.ts';

describe('tool routing', () => {
  it('has a route for every tool and no route without a tool', () => {
    expect(Object.keys(ROUTES).sort()).toEqual(TOOLS.map((t) => t.path).sort());
  });

  it('puts every tool in exactly one group', () => {
    const grouped = TOOL_GROUPS.flatMap((g) => g.tools.map((t) => t.path));
    expect(grouped.sort()).toEqual(TOOLS.map((t) => t.path).sort());
  });

  it('has a home index icon for every tool and none without a tool', () => {
    expect(Object.keys(TOOL_ICONS).sort()).toEqual(TOOLS.map((t) => t.path).sort());
  });
});
