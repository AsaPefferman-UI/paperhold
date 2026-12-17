import { useEffect, type ReactNode } from 'react';
import { SITE } from '../site.ts';
import type { ToolMeta } from '../tools.ts';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { Icon } from './Icon.tsx';
import './ToolPage.css';

export function ToolPage({
  tool,
  notice,
  children,
}: {
  tool: ToolMeta;
  /**
   * A caveat shown under the title, always visible (e.g. what a visual signature is not). It
   * may end in a disclosure with the details, as long as the visible part is accurate alone.
   */
  notice?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    document.title = `${tool.name} | ${SITE.name}`;
  }, [tool.name]);
  return (
    <div className="tool">
      <div className="tool-head">
        <h1>{tool.name}</h1>
        <p className="lede">{tool.description}</p>
        <p className="privacy-note">
          <Icon name="lock" size={18} /> Your files stay on this device. Nothing is uploaded.
        </p>
        {notice && (
          <div className="notice notice-with-icon" role="note">
            <Icon name="alert" size={18} />
            <div className="notice-body">{notice}</div>
          </div>
        )}
      </div>
      <div className="tool-body">
        <ErrorBoundary>{children}</ErrorBoundary>
      </div>
    </div>
  );
}
