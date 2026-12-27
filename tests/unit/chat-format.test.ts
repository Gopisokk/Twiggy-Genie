import { describe, expect, it } from 'vitest';
import { formatPlainChatMessage } from '@twiggy/shared';

describe('Plain natural chat formatting & English defaults', () => {
  it('strips visible Markdown symbols (**, *, #, ##, backticks, bullets, links) while preserving prices and Hindi text', () => {
    const raw = [
      '## Order Summary',
      'Certainly! Here is your **Masala Dosa** for *₹286*:',
      '- **Subtotal**: ₹572',
      '* **Delivery**: ₹30',
      '---',
      'Total payable is `₹631` from [Chaat Hub](https://example.com).',
      'मुझे **पनीर डोसा** पसंद है।',
    ].join('\n');

    const cleaned = formatPlainChatMessage(raw);
    expect(cleaned).not.toContain('**');
    expect(cleaned).not.toContain('##');
    expect(cleaned).not.toContain('`');
    expect(cleaned).not.toContain('---');
    expect(cleaned).not.toMatch(/^\s*[-*]\s+/m);
    expect(cleaned).not.toContain('https://example.com');
    expect(cleaned).toContain('Order Summary');
    expect(cleaned).toContain('Masala Dosa');
    expect(cleaned).toContain('₹572');
    expect(cleaned).toContain('₹631');
    expect(cleaned).toContain('Chaat Hub');
    expect(cleaned).toContain('मुझे पनीर डोसा पसंद है।');
  });

  it('strips stray unclosed ** or trailing hashes mid-stream without harming math or ₹ amounts', () => {
    expect(formatPlainChatMessage('Total is **₹1,250')).toBe('Total is ₹1,250');
    expect(formatPlainChatMessage('2 * 3 = 6')).toBe('2 * 3 = 6');
    expect(formatPlainChatMessage('### Great pick!')).toBe('Great pick!');
    expect(formatPlainChatMessage('Order over ₹2,000 needs approval.')).toBe(
      'Order over ₹2,000 needs approval.',
    );
  });
});
