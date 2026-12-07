import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderPage } from '../test/render';
import { LoadFailedState, LoadingState, NoResults, ResultCount } from './TableStates';

describe('TableStates', () => {
  it('announces loading as a status', () => {
    renderPage(<LoadingState />);
    expect(screen.getByRole('status')).toHaveTextContent('common.loading');
  });

  it('announces a failure and offers Try again only when the page can reload', async () => {
    const retry = vi.fn();
    const { unmount } = renderPage(<LoadFailedState message="failed" onRetry={retry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('failed');
    await userEvent.setup().click(screen.getByRole('button', { name: 'table.retry' }));
    expect(retry).toHaveBeenCalledOnce();
    unmount();
    renderPage(<LoadFailedState message="failed" />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('the result count is an atomic status that can take the focus without being a Tab stop', () => {
    renderPage(<ResultCount>Showing 2 of 5</ResultCount>);
    const count = screen.getByRole('status');
    expect(count).toHaveTextContent('Showing 2 of 5');
    expect(count).toHaveAttribute('aria-atomic', 'true');
    expect(count).toHaveAttribute('tabindex', '-1');
  });

  it('no results: the default or given message, and Clear filters when something can be cleared', async () => {
    const clear = vi.fn();
    const { unmount } = renderPage(<NoResults onClear={clear} />);
    expect(screen.getByText('table.noResults')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'table.clearFilters' }));
    expect(clear).toHaveBeenCalledOnce();
    unmount();
    renderPage(<NoResults message="none for this status" />);
    expect(screen.getByText('none for this status')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
