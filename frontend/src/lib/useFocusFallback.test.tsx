import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { renderPage } from '../test/render';
import { useFocusFallback } from './useFocusFallback';

function List() {
  const [rows, setRows] = useState(['a', 'b']);
  const count = useRef<HTMLParagraphElement>(null);
  const arm = useFocusFallback(rows, () => count.current);
  return (
    <>
      <p ref={count} tabIndex={-1}>
        {rows.length} rows
      </p>
      {rows.map((r) => (
        <button
          key={r}
          type="button"
          onClick={() => {
            arm();
            setRows((all) => all.filter((x) => x !== r));
          }}
        >
          remove {r}
        </button>
      ))}
      <button type="button" onClick={() => setRows((all) => [...all])}>
        refresh
      </button>
    </>
  );
}

describe('useFocusFallback', () => {
  it('moves a lost focus to the fallback after the change it was armed for', async () => {
    renderPage(<List />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'remove a' }));
    expect(screen.getByText('1 rows')).toHaveFocus();
  });

  it('leaves the focus alone when it was not lost, or when it was not armed', async () => {
    renderPage(<List />);
    const user = userEvent.setup();
    const refresh = screen.getByRole('button', { name: 'refresh' });
    await user.click(refresh);
    expect(refresh).toHaveFocus();
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Tab}');
    expect(screen.getByText('2 rows')).not.toHaveFocus();
  });
});
