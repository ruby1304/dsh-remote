'use strict'

const $ = id => document.getElementById(id)
const state = { setup: null, plan: null }

async function request(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', ...options })
  const body = await response.json().catch(() => ({ ok: false, error: { message: `HTTP ${response.status}` } }))
  if (!response.ok || body.ok === false) throw new Error(body.error?.message || `HTTP ${response.status}`)
  return body
}

async function post(path, body = {}) {
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function notice(message) {
  const element = $('notice')
  element.textContent = message
  element.classList.remove('hidden')
  clearTimeout(notice.timer)
  notice.timer = setTimeout(() => element.classList.add('hidden'), 4500)
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function setBusy(button, busy, labels) {
  button.disabled = busy
  button.textContent = busy ? labels.busy : labels.idle
}

function credentialPayload() {
  if ($('credential-source').value === 'keychain') return { credentialSource: 'keychain' }
  const token = $('setup-token').value.trim()
  if (!token) throw new Error('Paste a Cloudflare API Token first.')
  return { credentialSource: 'request', token }
}

function targetPayload() {
  const hostname = $('setup-hostname').value.trim().toLowerCase()
  const email = $('setup-email').value.trim().toLowerCase()
  if (!hostname || !email) throw new Error('Enter the phone hostname and allowed OTP email.')
  return {
    hostname,
    email,
    ...($('setup-account').value ? { accountId: $('setup-account').value } : {}),
  }
}

function credentialChanged() {
  const keychain = $('credential-source').value === 'keychain'
  $('token-field').classList.toggle('hidden', keychain)
  if (keychain) $('setup-token').value = ''
}

function renderList(element, values) {
  element.replaceChildren()
  for (const value of values) {
    const item = document.createElement('li')
    item.textContent = value
    element.append(item)
  }
}

async function refreshDevicesAndPlugin() {
  const [status, devices] = await Promise.all([
    request('/api/dsh-remote/status'),
    request('/api/dsh-remote/devices'),
  ])
  $('version').textContent = `v${status.version}`
  $('summary').textContent = status.publicBaseUrl
    ? `Phone origin: ${status.publicBaseUrl}`
    : 'Run the HTTPS setup below before pairing a phone.'
  const list = $('device-list')
  list.replaceChildren()
  if (devices.devices.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = 'No paired devices.'
    list.append(empty)
  }
  for (const device of devices.devices) {
    const row = document.createElement('div')
    row.className = 'device'
    const copy = document.createElement('div')
    const name = document.createElement('strong')
    name.textContent = device.name
    const meta = document.createElement('small')
    meta.textContent = `Last seen ${formatDate(device.lastSeenAt)} · expires ${formatDate(device.expiresAt)}`
    copy.append(name, meta)
    const revoke = document.createElement('button')
    revoke.className = 'danger'
    revoke.type = 'button'
    revoke.textContent = 'Revoke'
    revoke.addEventListener('click', async () => {
      revoke.disabled = true
      try {
        await post('/api/dsh-remote/devices/revoke', { deviceId: device.id })
        await refreshDevicesAndPlugin()
      } catch (error) {
        notice(error.message)
        revoke.disabled = false
      }
    })
    row.append(copy, revoke)
    list.append(row)
  }
  $('revoke-all-button').disabled = devices.devices.length === 0
}

function renderSetupStatus(setup) {
  state.setup = setup
  $('setup-phase').textContent = setup.phase
  $('cloudflare-summary').textContent = setup.cloudflared
    ? `${setup.cloudflared.version}. DSH stays on loopback; only /m will be exposed behind email OTP.`
    : 'cloudflared is not installed or executable. The wizard never downloads it.'
  renderList($('setup-permissions'), setup.permissions)
  const keychain = setup.credentialSources.keychain
  const keychainOption = $('credential-source').querySelector('option[value="keychain"]')
  keychainOption.disabled = !keychain.available
  keychainOption.textContent = keychain.displayName
  if (!keychain.available && $('credential-source').value === 'keychain') $('credential-source').value = 'request'
  credentialChanged()

  const recovering = ['applying', 'recovery', 'rolling-back', 'rollback-failed'].includes(setup.phase)
  $('setup-recovery').classList.toggle('hidden', !recovering)
  $('setup-error').textContent = setup.lastError || 'The journal can be retried or safely rolled back.'
  $('setup-intents').textContent = setup.unresolvedIntents.length
    ? `Unresolved ownership: ${setup.unresolvedIntents.map(intent => `${intent.kind}: ${intent.target}`).join(', ')}`
    : 'All recorded cloud resources still have durable IDs.'
  const active = setup.phase !== 'idle' && setup.phase !== 'rolled-back'
  $('setup-actions').classList.toggle('hidden', !active)
  if (setup.target) {
    $('setup-hostname').value = setup.target.hostname
    $('setup-email').value = setup.target.email
  }
}

async function refreshSetup() {
  const body = await request('/api/dsh-remote/setup/status')
  renderSetupStatus(body.setup)
}

$('credential-source').addEventListener('change', credentialChanged)

$('setup-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = $('plan-button')
  setBusy(button, true, { busy: 'Checking Cloudflare…', idle: '1. Check and preview' })
  try {
    const body = await post('/api/dsh-remote/setup/plan', { ...targetPayload(), ...credentialPayload() })
    state.plan = body.plan
    const accountSelect = $('setup-account')
    accountSelect.replaceChildren()
    if (body.plan.accounts.length > 1) {
      const prompt = document.createElement('option')
      prompt.value = ''
      prompt.textContent = 'Choose an account'
      accountSelect.append(prompt)
      for (const account of body.plan.accounts) {
        const option = document.createElement('option')
        option.value = account.id
        option.textContent = account.name
        accountSelect.append(option)
      }
      $('account-field').classList.remove('hidden')
    }
    renderList($('plan-actions'), body.plan.actions)
    const conflicts = $('plan-conflicts')
    conflicts.textContent = body.plan.conflicts.join(' · ')
    conflicts.classList.toggle('hidden', body.plan.conflicts.length === 0)
    $('plan-result').classList.remove('hidden')
    $('apply-button').disabled = !body.plan.ready
    $('setup-confirmation').value = ''
    if (!body.plan.ready) notice(body.plan.conflicts.join(' · ') || 'Choose an account and preview again.')
  } catch (error) {
    notice(error.message)
  } finally {
    setBusy(button, false, { busy: 'Checking Cloudflare…', idle: '1. Check and preview' })
  }
})

$('apply-button').addEventListener('click', async () => {
  const button = $('apply-button')
  setBusy(button, true, { busy: 'Applying safely…', idle: '2. Apply this plan' })
  try {
    const body = await post('/api/dsh-remote/setup/apply', {
      ...targetPayload(),
      ...credentialPayload(),
      confirmation: $('setup-confirmation').value.trim().toLowerCase(),
    })
    $('setup-token').value = ''
    notice(`Setup completed for ${body.setup.publicUrl}`)
    await Promise.all([refreshSetup(), refreshDevicesAndPlugin()])
  } catch (error) {
    notice(error.message)
    await refreshSetup().catch(() => undefined)
  } finally {
    setBusy(button, false, { busy: 'Applying safely…', idle: '2. Apply this plan' })
  }
})

$('verify-button').addEventListener('click', async () => {
  const button = $('verify-button')
  $('propagation-note').classList.remove('hidden')
  $('verification-result').classList.add('hidden')
  setBusy(button, true, { busy: 'Waiting for Cloudflare…', idle: '3. Verify HTTPS and Access' })
  try {
    const body = await post('/api/dsh-remote/setup/verify')
    const verification = body.verification
    const lines = Object.entries(verification.checks).map(([name, check]) => `${name}: ${check.ok ? 'OK' : 'FAILED'} — ${check.detail}`)
    $('verification-result').textContent = `${lines.join('\n')}\n${verification.next}`
    $('verification-result').classList.remove('hidden')
    if (verification.ready) notice('HTTPS tunnel and Cloudflare Access are ready. Open the phone URL and complete OTP.')
  } catch (error) {
    notice(error.message)
  } finally {
    $('propagation-note').classList.add('hidden')
    setBusy(button, false, { busy: 'Waiting for Cloudflare…', idle: '3. Verify HTTPS and Access' })
  }
})

$('rollback-button').addEventListener('click', async () => {
  const button = $('rollback-button')
  setBusy(button, true, { busy: 'Checking ownership before rollback…', idle: 'Safe rollback' })
  try {
    const body = await post('/api/dsh-remote/setup/rollback', credentialPayload())
    $('setup-token').value = ''
    notice(`Rollback finished. Retained: ${body.rollback.retained.join(', ')}`)
    state.plan = null
    $('plan-result').classList.add('hidden')
    await Promise.all([refreshSetup(), refreshDevicesAndPlugin()])
  } catch (error) {
    notice(error.message)
    await refreshSetup().catch(() => undefined)
  } finally {
    setBusy(button, false, { busy: 'Checking ownership before rollback…', idle: 'Safe rollback' })
  }
})

$('issue-button').addEventListener('click', async () => {
  const button = $('issue-button')
  button.disabled = true
  try {
    const body = await post('/api/dsh-remote/pair/issue')
    $('pair-url').value = body.pairing.url
    $('pair-expiry').textContent = `Expires ${formatDate(body.pairing.expiresAt)}`
    $('pair-result').classList.remove('hidden')
  } catch (error) {
    notice(error.message)
  } finally {
    button.disabled = false
  }
})

$('copy-button').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('pair-url').value)
  notice('Pairing link copied.')
})

$('revoke-all-button').addEventListener('click', async () => {
  const button = $('revoke-all-button')
  button.disabled = true
  try {
    await post('/api/dsh-remote/devices/revoke-all')
    await refreshDevicesAndPlugin()
  } catch (error) {
    notice(error.message)
  } finally {
    button.disabled = false
  }
})

Promise.all([refreshDevicesAndPlugin(), refreshSetup()]).catch(error => notice(error.message))
