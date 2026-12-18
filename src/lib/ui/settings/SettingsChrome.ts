import { Html } from '@effect/ui/html';
import { Schema } from 'effect';

export const settingsSections = [
  { href: '/settings', label: 'General' },
  { href: '/settings/account', label: 'Account' },
  { href: '/settings/api-keys', label: 'API Keys' },
  { href: '/settings/subscriptions', label: 'Subscriptions' },
  { href: '/settings/pricing', label: 'Pricing' },
  { href: '/settings/devices', label: 'Devices' },
  { href: '/settings/data', label: 'Data' },
  { href: '/settings/about', label: 'About' },
] as const;

export const SettingsNav = Html.component({
  name: 'SettingsNav',
  props: Schema.Struct({ currentPath: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.nav
      .class('settings-nav')
      .attr('aria-label', 'Settings')
      .children(
        settingsSections.map((section) =>
          h.a
            .key(section.href)
            .attrs({
              href: section.href,
              'aria-current': h.props.currentPath === section.href ? 'page' : undefined,
            })
            .children(section.label),
        ),
      ),
});
