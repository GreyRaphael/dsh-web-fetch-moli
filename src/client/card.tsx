/**
 * The Moli plugin configuration card: backend selection (local Moli daemon or
 * remote CDP), the feature toggles that matter for micro-frontend rendering,
 * and the resource controls.
 *
 * The form frame and the value controls come from
 * `@deepseek-ai/dsh-client-ui-primitives` — a module the browser shell seeds
 * into the frozen module table — so this bundle carries neither a copy of the
 * form model nor its own styling of the same widgets. Only the shapes the
 * shared set does not cover stay local: the frame around the backend selector
 * (a shared `SegmentedControl` whose two options gate other fields) and the
 * override badge beside a checkbox.
 *
 * @module dsh-web-fetch-moli/client/card
 */

import {
  Checkbox, SegmentedControl, SettingsForm, SettingsValueField,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
// Type-only: pulls the official 'plugins.bundle.config' SlotMap augmentation from dsh >= 0.3.0-rc.1.
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MoliCardFace } from './controller.ts'
import css from './card.module.css'

export type MoliCardProps =
  PropsRuntime<'plugins.bundle.config'>
  & PropsLocale<'web-fetch-moli'>
  & InjectFace<MoliCardFace>

/** Fields the shared control should mark for a numeric keypad. */
const NUMERIC: ReadonlySet<string> = new Set(['timeoutMs', 'maxConcurrency', 'challengeWaitMs', 'challengeRetries'])

/** Backends in display order, paired with their copy keys. */
const BACKENDS = [
  { value: 'local', label: 'backendLocal', hint: 'backendLocalHint' },
  { value: 'cdp', label: 'backendCdp', hint: 'backendCdpHint' },
] as const

/** Base id of the backend selector: each tab is `<id>-<value>`, controlling `<id>-<value>-panel`. */
const BACKEND_ID = 'plugin-config-moli-backend'

/** Fields whose rules are long enough to live behind the label's information button. */
type HelpKey = 'cdpEndpointHelp' | 'timeoutMsHelp' | 'maxConcurrencyHelp'

export function MoliCard(props: MoliCardProps) {
  const { t } = props
  if (props.view === 'summary') {
    return t('description')
  }

  const state = props.useMoliCard(snapshot => snapshot)
  const disabled = !state.writable || state.saving
  const backend = state.backend.text === 'cdp' ? 'cdp' : 'local'
  const activeBackend = BACKENDS.find(option => option.value === backend) ?? BACKENDS[0]

  const valueField = (
    field: 'moliPath' | 'cdpEndpoint' | 'timeoutMs' | 'maxConcurrency' | 'challengeWaitMs' | 'challengeRetries',
    options?: { id?: string; disabled?: boolean; placeholder?: string; help?: HelpKey },
  ) => (
    <SettingsValueField
      id={options?.id ?? `plugin-config-moli-${field}`}
      label={t(field)}
      hint={t(`${field}Hint`)}
      placeholder={options?.placeholder ?? (t(`${field}Placeholder`) || '')}
      overriddenLabel={t('overridden')}
      resetLabel={t('reset')}
      invalidLabel={t('invalidText')}
      {...options?.help === undefined ? {} : { help: { label: t('helpLabel'), content: <p>{t(options.help)}</p> } }}
      {...NUMERIC.has(field) ? { numeric: true } : {}}
      disabled={options?.disabled ?? disabled}
      {...state[field]}
      onEdit={(text) => { props.edit(field, text) }}
      onReset={() => { props.resetField(field) }}
    />
  )

  /**
   * A boolean toggle. The shipped `Checkbox` draws the box and its label but
   * not the override badge or the reset beside it, so the row supplies those
   * two: dropping them would hide the only way back to the deployment default.
   */
  const toggle = (
    field: 'denoise' | 'bypassCsp' | 'ignoreCertificateErrors' | 'autoScrollSentinel' | 'shareBrowserContext',
    options?: { id?: string; disabled?: boolean; defaultChecked?: boolean },
  ) => {
    const off = options?.disabled ?? disabled
    const current = state[field]
    const checked = current.text === '' ? (options?.defaultChecked ?? true) : current.text === 'true'
    return (
      <div key={field} className={css.toggle}>
        <div className={css.toggleRow}>
          <Checkbox
            checked={checked}
            label={t(field)}
            disabled={off}
            onChange={(next) => { props.edit(field, next ? 'true' : 'false') }}
          />
          {current.overridden
            ? (
              <span className={css.badges}>
                <span className={css.badge}>{t('overridden')}</span>
                <button
                  type="button"
                  className={css.reset}
                  disabled={off}
                  onClick={() => { props.resetField(field) }}
                >
                  {t('reset')}
                </button>
              </span>
            )
            : null}
        </div>
        <p className={css.hint}>{t(`${field}Hint`)}</p>
      </div>
    )
  }

  return (
    <SettingsForm
      flushStart
      labels={{
        unavailable: t('unavailable'),
        readOnly: t('readOnly'),
        saveFailed: t('saveFailed'),
        save: t('save'),
        saving: t('saving'),
      }}
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <div className={css.backend}>
        <div className={css.backendHead}>
          <span className={css.backendLegend}>{t('backendLabel')}</span>
          {state.backend.overridden
            ? (
              <span className={css.badges}>
                <span className={css.badge}>{t('overridden')}</span>
                <button
                  type="button"
                  className={css.reset}
                  disabled={disabled}
                  onClick={() => { props.resetField('backend') }}
                >
                  {t('reset')}
                </button>
              </span>
            )
            : null}
        </div>
        <SegmentedControl
          id={BACKEND_ID}
          className={css.backendControl}
          label={t('backendLabel')}
          value={backend}
          disabled={disabled}
          options={BACKENDS.map(option => ({
            value: option.value,
            label: t(option.label),
            title: t(option.hint),
          }))}
          onChange={(next) => { props.edit('backend', next) }}
        />
        <p className={css.backendHint}>{t(activeBackend.hint)}</p>
      </div>

      {/* Only the active backend's fields render: the tablist above controls this panel. */}
      <div role="tabpanel" id={`${BACKEND_ID}-${backend}-panel`} aria-labelledby={`${BACKEND_ID}-${backend}`}>
        {backend === 'local'
          ? valueField('moliPath')
          : (
            <>
              {valueField('cdpEndpoint', { placeholder: '127.0.0.1:9222', help: 'cdpEndpointHelp' })}
              {toggle('shareBrowserContext')}
            </>
          )}
      </div>
      {toggle('bypassCsp')}
      {toggle('ignoreCertificateErrors', { defaultChecked: false })}
      {toggle('autoScrollSentinel')}
      {toggle('denoise')}
      {valueField('timeoutMs', { help: 'timeoutMsHelp' })}
      {valueField('maxConcurrency', { help: 'maxConcurrencyHelp' })}
      {valueField('challengeWaitMs')}
      {valueField('challengeRetries')}
    </SettingsForm>
  )
}
