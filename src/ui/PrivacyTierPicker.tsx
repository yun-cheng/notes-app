import { PRIVACY_TIERS, type PrivacyTier } from '../domain/privacyTiers';
import { Icon } from './Icon';

/**
 * Visual 3-tier privacy selector (Standard / Screen-Locked / End-to-End Encrypted) that shows upfront what each tier
 * keeps and which features it turns off before the user picks it.
 */
export function PrivacyTierPicker({
  value,
  onChange,
  disabled,
  label = 'Privacy tier',
  name = 'privacy-tier',
}: {
  value: PrivacyTier;
  onChange: (tier: PrivacyTier) => void;
  disabled?: boolean;
  label?: string;
  name?: string;
}) {
  return (
    <div className="privacy-tiers" role="radiogroup" aria-label={label}>
      {PRIVACY_TIERS.map((tier) => {
        const selected = value === tier.id;
        return (
          <label key={tier.id} className={`privacy-tier${selected ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`}>
            <span className="privacy-tier__head">
              <input
                type="radio"
                name={name}
                value={tier.id}
                checked={selected}
                disabled={disabled}
                onChange={() => onChange(tier.id)}
              />
              <Icon name={tier.id === 'standard' ? 'notes' : 'lock'} size={15} />
              <span className="privacy-tier__title">{tier.label}</span>
            </span>
            <span className="privacy-tier__tagline">{tier.tagline}</span>
            {selected && (
              <div className="privacy-tier__details">
                <div className="privacy-tier__col">
                  <div className="privacy-tier__subhead">What you keep</div>
                  <ul className="privacy-tier__list privacy-tier__list--keep">
                    {tier.keeps.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
                {tier.loses.length > 0 && (
                  <div className="privacy-tier__col">
                    <div className="privacy-tier__subhead privacy-tier__subhead--warn">What you’ll lose</div>
                    <ul className="privacy-tier__list privacy-tier__list--lose">
                      {tier.loses.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </label>
        );
      })}
    </div>
  );
}
