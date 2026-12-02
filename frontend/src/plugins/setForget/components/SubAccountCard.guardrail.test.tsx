import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import SubAccountCard from './SubAccountCard';
import { SubAccount } from '../hooks/useSubAccount';
import { GuardRail } from '../guardrails';

const mockAccount: SubAccount = {
  address: '0x1234567890abcdef1234567890abcdef12345678',
  mainVault: '0xabcdefghijklmnop1234567890abcdef',
  threshold: '0.01',
  target: '0.05',
  cooldown: 300,
  maxDaily: 10,
  isActive: true,
  createdAt: 1000000,
  sequence: 1,
  totalSpentToday: 0,
  updatedAt: 1000000,
};

const mockOnUpdate = vi.fn();
const mockOnDelete = vi.fn();

const rail = (overrides: Partial<GuardRail> = {}) =>
  ({
    kind: 'ready',
    label: 'Ready — the next low-balance event tops you up.',
    ...overrides,
  }) as GuardRail;

describe('SubAccountCard — guard-rail strip', () => {
  it('says nothing when there is no guard state', () => {
    render(
      <SubAccountCard
        account={mockAccount}
        onUpdate={mockOnUpdate}
        onDelete={mockOnDelete}
      />,
    );

    expect(screen.queryByTestId('guard-rail')).not.toBeInTheDocument();
  });

  it('renders the label of the given state', () => {
    render(
      <SubAccountCard
        account={mockAccount}
        onUpdate={mockOnUpdate}
        onDelete={mockOnDelete}
        guardRail={rail()}
      />,
    );

    const strip = screen.getByTestId('guard-rail');
    expect(strip).toBeInTheDocument();
    expect(strip).toHaveAttribute('data-rail', 'ready');
    expect(screen.getByText(/Ready/)).toBeInTheDocument();
  });

  it('shows the guard\'s own revert string as the reason', () => {
    render(
      <SubAccountCard
        account={mockAccount}
        onUpdate={mockOnUpdate}
        onDelete={mockOnDelete}
        guardRail={rail({
          kind: 'cooldown',
          label: 'Cooldown — the next top-up is available in 42s.',
          reason: 'Cooldown period active',
          retryAfterSeconds: 42,
        })}
      />,
    );

    expect(screen.getByTestId('guard-rail')).toHaveAttribute('data-rail', 'cooldown');
    expect(screen.getByTestId('guard-rail-reason')).toHaveTextContent(
      'Cooldown period active',
    );
    expect(screen.getByText(/42s/)).toBeInTheDocument();
  });

  it('renders the daily-limit state', () => {
    render(
      <SubAccountCard
        account={mockAccount}
        onUpdate={mockOnUpdate}
        onDelete={mockOnDelete}
        guardRail={rail({
          kind: 'daily-limit',
          label: 'Daily top-up limit reached (10 of 10). Resets at 00:00 UTC.',
          reason: 'Daily refill limit reached',
          used: 10,
          limit: 10,
          resetsAt: 1704201600,
        })}
      />,
    );

    expect(screen.getByTestId('guard-rail')).toHaveAttribute('data-rail', 'daily-limit');
    expect(screen.getByText(/10 of 10/)).toBeInTheDocument();
    expect(screen.getByTestId('guard-rail-reason')).toHaveTextContent(
      'Daily refill limit reached',
    );
  });

  it('renders no reason chip for a state the guard does not revert on', () => {
    render(
      <SubAccountCard
        account={mockAccount}
        onUpdate={mockOnUpdate}
        onDelete={mockOnDelete}
        guardRail={rail({
          kind: 'waiting',
          label: 'Waiting for the first low-balance event.',
        })}
      />,
    );

    expect(screen.getByTestId('guard-rail')).toHaveAttribute('data-rail', 'waiting');
    expect(screen.queryByTestId('guard-rail-reason')).not.toBeInTheDocument();
  });
});
