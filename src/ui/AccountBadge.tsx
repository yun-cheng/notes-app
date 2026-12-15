import type { CSSProperties } from 'react';
import { Link, NavLink } from 'react-router';
import { isDemoAccount } from '../auth/account';
import { useAccount } from '../auth/AuthContext';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { Avatar } from './Avatar';
import { useReportsSummary } from '../state/reports';
import { reportUnder } from './reportHere';
import { Icon } from './Icon';
import { usePopover } from './usePopover';

const DEMO_WORDS = 'The demo account, for trying the app. Running npm run demo puts its sample notes back as they were.';
const MENU_WIDTH = 232;

/**
 * The open account, the other accounts signed in on this browser to switch to, and adding or signing out of one.
 * Opens from the account at the foot of the sidebar; a phone has them in its Account tab (`AccountSwitcher`).
 */
function AccountMenu({ close, style }: { close: () => void; style: CSSProperties | undefined }) {
  const { account, others, switchTo, addAccount, signOut } = useAccount();
  const { locks } = useServices();
  const hasUnlockedPrivate = useCardsSelect((v) => v.vaults.some((x) => x.lock === 'pin' && !v.locked.has(x.id)));
  const run = (action: () => void) => () => {
    close();
    action();
  };
  return (
    <div className="style-menu account-menu" style={style}>
      <div className="account-menu__me">
        <Avatar account={account} size={40} />
        <span className="account-menu__who">
          <strong>
            {account.name}
            {isDemoAccount(account) && <span className="demo-tag">Demo</span>}
          </strong>
          <span>{account.email}</span>
        </span>
      </div>
      {others.length > 0 && <p className="account-menu__label">Switch to</p>}
      {others.map((other) => (
        <button key={other.id} type="button" className="account-menu__item" onClick={run(() => switchTo(other))}>
          <Avatar account={other} />
          <span className="account-menu__who">
            <strong>
              {other.name}
              {isDemoAccount(other) && <span className="demo-tag">Demo</span>}
            </strong>
            <span>{other.email}</span>
          </span>
        </button>
      ))}
      <hr />
      {hasUnlockedPrivate && (
        <button type="button" className="account-menu__item" onClick={run(() => locks.lockAll())}>
          <Icon name="lock" />
          Lock private spaces
        </button>
      )}
      <button type="button" className="account-menu__item" onClick={run(addAccount)}>
        <Icon name="plus" />
        Add another account
      </button>
      <Link to="/settings" className="account-menu__item" onClick={close}>
        <Icon name="settings" />
        Settings
      </Link>
      <button type="button" className="account-menu__item" onClick={run(() => reportUnder('bug'))}>
        <Icon name="comment" />
        Send feedback
      </button>
      <button type="button" className="account-menu__item" onClick={run(() => void signOut())}>
        <Icon name="signout" />
        {others.length ? `Sign out of ${account.name}` : 'Sign out'}
      </button>
    </div>
  );
}

/** Who is signed in, at the foot of the sidebar, so it's plain which account the notes belong to. */
export function SidebarAccount() {
  const { unread } = useReportsSummary();
  const { account } = useAccount();
  const menu = usePopover<HTMLDivElement>();
  const demo = isDemoAccount(account);
  return (
    <div className="sidebar__account-wrap" ref={menu.root}>
      <div className="sidebar__account-row">
        <button
          type="button"
          className="nav-item sidebar__account"
          aria-expanded={!!menu.open}
          aria-label={`${account.name} (${account.email}): switch account or sign out`}
          title={demo ? DEMO_WORDS : 'Switch account or sign out'}
          onClick={menu.toggle}
        >
          <Avatar account={account} />
          <span className="sidebar__who">
            <span className="sidebar__name">
              {account.name}
              {demo && <span className="demo-tag">Demo</span>}
            </span>
            <span className="sidebar__email">{account.email}</span>
          </span>
        </button>
        <NavLink
          to="/settings"
          className="icon-btn sidebar__settings-btn"
          aria-label={unread ? 'Settings, with news about feedback' : 'Settings'}
          title="Settings"
        >
          <Icon name="settings" size={18} />
          {unread > 0 && <span className="new-dot" />}
        </NavLink>
      </div>
      {menu.open && <AccountMenu close={menu.close} style={menu.fixedStyle(MENU_WIDTH)} />}
    </div>
  );
}

/**
 * The account and the others signed in on this browser, as a list to switch from, with Add another account: the top of a
 * phone's Account tab, as the account menu has them on a computer.
 */
export function AccountSwitcher() {
  const { account, others, switchTo, addAccount } = useAccount();
  const { locks } = useServices();
  const hasUnlockedPrivate = useCardsSelect((v) => v.vaults.some((x) => x.lock === 'pin' && !v.locked.has(x.id)));
  return (
    <div className="account-switcher">
      <div className="account-menu__me">
        <Avatar account={account} size={48} />
        <span className="account-menu__who">
          <strong>
            {account.name}
            {isDemoAccount(account) && <span className="demo-tag">Demo</span>}
          </strong>
          <span>{account.email}</span>
        </span>
      </div>
      {others.length > 0 && <p className="account-menu__label">Switch to</p>}
      {others.map((other) => (
        <button key={other.id} type="button" className="account-menu__item" onClick={() => switchTo(other)}>
          <Avatar account={other} />
          <span className="account-menu__who">
            <strong>
              {other.name}
              {isDemoAccount(other) && <span className="demo-tag">Demo</span>}
            </strong>
            <span>{other.email}</span>
          </span>
        </button>
      ))}
      {hasUnlockedPrivate && (
        <button type="button" className="account-menu__item" onClick={() => locks.lockAll()}>
          <Icon name="lock" />
          Lock private spaces
        </button>
      )}
      <button type="button" className="account-menu__item" onClick={addAccount}>
        <Icon name="plus" />
        Add another account
      </button>
    </div>
  );
}

/** "Demo" by every page's title while in the demo account, so it isn't taken for your own. */
export function DemoTag() {
  const { account } = useAccount();
  if (!isDemoAccount(account)) return null;
  return (
    <Link to="/settings" className="demo-tag demo-tag--head" title={DEMO_WORDS}>
      Demo
    </Link>
  );
}

/** The phone's Account tab's icon: the account's photo, with a dot for news about feedback. */
export function AccountIcon() {
  const { account } = useAccount();
  const { unread } = useReportsSummary();
  return (
    <span className="account-icon">
      <Avatar account={account} size={20} />
      {unread > 0 && <span className="new-dot" role="img" aria-label="News about feedback" />}
    </span>
  );
}
