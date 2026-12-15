import { PRIVACY_TIERS, type PrivacyTier } from '../domain/privacyTiers';
import { Icon, type IconName } from './Icon';

const ICON: Record<PrivacyTier, IconName> = { standard: 'notes', locked: 'lock', encrypted: 'shield' };

/**
 * The privacy level picker (Standard / Screen-Locked / End-to-End Encrypted, or just `tiers`), showing what the
 * chosen one keeps and what it turns off before it's applied. Each option is named by its title and described by its
 * tagline (and, chosen, its lists), so a screen reader doesn't read the whole card as its name.
 */
export function PrivacyTierPicker({
  value,
  onChange,
  disabled,
  label = 'Privacy level',
  name = 'privacy-tier',
  tiers,
}: {
  value: PrivacyTier;
  onChange: (tier: PrivacyTier) => void;
  disabled?: boolean;
  label?: string;
  name?: string;
  tiers?: readonly PrivacyTier[];
}) {
  const shown = tiers ? PRIVACY_TIERS.filter((t) => tiers.includes(t.id)) : PRIVACY_TIERS;
  return (
    <fieldset className="privacy-tiers" disabled={disabled}>
      <legend className="privacy-tiers__legend">{label}</legend>
      {shown.map((tier) => {
        const selected = value === tier.id;
        const id = `${name}-${tier.id}`;
        return (
          <div key={tier.id} className={`privacy-tier${selected ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`}>
            <label className="privacy-tier__head">
              <input
                type="radio"
                name={name}
                value={tier.id}
                checked={selected}
                aria-labelledby={`${id}-title`}
                aria-describedby={selected ? `${id}-tagline ${id}-details` : `${id}-tagline`}
                onChange={() => onChange(tier.id)}
              />
              <Icon name={ICON[tier.id]} size={15} />
              <span id={`${id}-title`} className="privacy-tier__title">
                {tier.label}
              </span>
            </label>
            <span id={`${id}-tagline`} className="privacy-tier__tagline">
              {tier.tagline}
            </span>
            {selected && (
              <div id={`${id}-details`} className="privacy-tier__details">
                <div className="privacy-tier__col">
                  <p className="privacy-tier__subhead">What you keep</p>
                  <ul className="privacy-tier__list privacy-tier__list--keep">
                    {tier.keeps.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
                {tier.loses.length > 0 && (
                  <div className="privacy-tier__col">
                    <p className="privacy-tier__subhead privacy-tier__subhead--warn">What you’ll lose</p>
                    <ul className="privacy-tier__list privacy-tier__list--lose">
                      {tier.loses.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}
