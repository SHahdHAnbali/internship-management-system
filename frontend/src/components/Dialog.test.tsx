import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { renderPage } from '../test/render';
import { Dialog } from './Dialog';

/** A page with rows; each opens a dialog. `removeOnClose` takes the row away when its dialog closes (filtered out). */
function Page({ removeOnClose = false, focusAfter = false }) {
  const [rows, setRows] = useState(['a', 'b']);
  const [open, setOpen] = useState<string | null>(null);
  const [inner, setInner] = useState(false);
  const close = () => {
    if (removeOnClose) setRows((r) => r.filter((x) => x !== open));
    setOpen(null);
    if (focusAfter) setTimeout(() => document.getElementById('elsewhere')?.focus());
  };
  return (
    <>
      <button type="button" id="elsewhere">
        elsewhere
      </button>
      {rows.map((r) => (
        <button key={r} type="button" onClick={() => setOpen(r)}>
          open {r}
        </button>
      ))}
      {open && (
        <Dialog open title={`dialog ${open}`} onClose={close}>
          <button type="button" onClick={close}>
            close
          </button>
          <button type="button" onClick={() => setInner(true)}>
            confirm
          </button>
          {inner && (
            <Dialog open title="confirmation" onClose={() => setInner(false)}>
              <button type="button" onClick={() => setInner(false)}>
                back
              </button>
            </Dialog>
          )}
        </Dialog>
      )}
    </>
  );
}

/** A dialog kept mounted and toggled with `open` (as some pages do). */
function Toggled() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        toggle
      </button>
      <Dialog open={open} title="toggled" onClose={() => setOpen(false)}>
        <button type="button" onClick={() => setOpen(false)}>
          done
        </button>
      </Dialog>
    </>
  );
}

describe('Dialog focus return', () => {
  it('gives the focus back to the button that opened it (Close or Esc)', async () => {
    renderPage(<Page />);
    const user = userEvent.setup();
    const opener = screen.getByRole('button', { name: 'open b' });
    await user.click(opener);
    await user.click(screen.getByRole('button', { name: 'close' }));
    expect(screen.queryByText('dialog b')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();

    await user.click(opener);
    screen.getByRole('button', { name: 'close' }).focus();
    // Esc: the browser fires `cancel` on the dialog (jsdom does not turn the key into it).
    fireEvent(document.querySelector('dialog')!, new Event('cancel'));
    expect(screen.queryByText('dialog b')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('does not focus a trigger that is gone (its row was filtered out)', async () => {
    renderPage(<Page removeOnClose />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'open a' }));
    await user.click(screen.getByRole('button', { name: 'close' }));
    expect(screen.queryByRole('button', { name: 'open a' })).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it('a page that moves the focus after closing keeps that focus', async () => {
    renderPage(<Page focusAfter />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'open a' }));
    await user.click(screen.getByRole('button', { name: 'close' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'elsewhere' })).toHaveFocus());
  });

  it('closing a dialog opened from another one returns the focus inside the first', async () => {
    renderPage(<Page />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'open a' }));
    const confirm = screen.getByRole('button', { name: 'confirm' });
    await user.click(confirm);
    await user.click(screen.getByRole('button', { name: 'back' }));
    expect(screen.queryByText('confirmation')).not.toBeInTheDocument();
    expect(confirm).toHaveFocus();
    expect(screen.getByText('dialog a')).toBeInTheDocument();
  });

  it('never takes the focus from elsewhere when it closes', async () => {
    renderPage(<Page />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'open a' }));
    const elsewhere = screen.getByRole('button', { name: 'elsewhere' });
    elsewhere.focus(); // focus already outside the dialog (e.g. another layer); jsdom has no modal top layer
    fireEvent(document.querySelector('dialog')!, new Event('cancel'));
    expect(screen.queryByText('dialog a')).not.toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
  });

  it('works for a dialog kept mounted and closed with `open`', async () => {
    renderPage(<Toggled />);
    const user = userEvent.setup();
    const toggle = screen.getByRole('button', { name: 'toggle' });
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'done' }));
    expect(toggle).toHaveFocus();
  });
});
