// @vitest-environment jsdom
import { afterEach, describe, it, expect } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { ReviewColGroup } from './review-layout';

afterEach(() => cleanup());

describe('ReviewColGroup', () => {
  // Category is sized so most real category full names fit on one line (the live budget's p90 is
  // ~72 chars ≈ 500px); at 248px a typical "Group / Name" spilled across Memo and Actions.
  it('gives Category 36% and Memo 18% of the table, payee absorbs the rest', () => {
    const { container } = render(
      <table>
        <ReviewColGroup />
      </table>
    );

    const widths = [...container.querySelectorAll('col')].map((c) => c.style.width);
    expect(widths).toEqual(['36px', '40px', '38px', '68px', '104px', '', '36%', '18%', '92px']);
  });
});
