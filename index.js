/* global SillyTavern, toastr */

const MODULE_NAME = 'void_quota_saver';
const BANNER_ID = 'vqs_banner';
const HIDDEN_CLASS = 'vqs-hidden';
const MODEL_METER_CLASS = 'vqs-message-meter';
const REQUEST_METER_ID = 'vqs_request_meter';
const VOID_MODELS_URL = 'https://api.voidai.app/v1/models';
const DEFAULTS = Object.freeze({
    enabled: false,
    hideInUi: true,
    showMessageMeters: true,
    manualPricingEnabled: false,
    manualInputRate: 0,
    manualOutputRate: 0,
    manualBaseCost: 0,
    mode: 'messages',
    keepLast: 12,
    keepFirst: 2,
    tokenBudget: 6000,
    minMessages: 4,
    dailyQuota: 0,
    dailyCreditsQuota: 0,
    estimatedUsed: 0,
    estimatedCredits: 0,
    exactCredits: 0,
    promptTokens: 0,
    completionTokens: 0,
    savedTokens: 0,
    requests: 0,
    lastRequestCredits: 0,
    lastRequestExact: false,
    lastInputTokens: 0,
    lastOutputTokens: 0,
    modelOverride: '',
    usageDate: '',
});

let restoreTimer = null;
let lastHiddenCount = 0;
let settingsPanel = null;
let modelCatalog = [];
let generationInput = null;
let lastRecordedRequest = null;
let networkObserverInstalled = false;
let originalFetch = null;

function context() {
    return SillyTavern?.getContext?.() ?? {};
}

function getSettings() {
    const { extensionSettings, saveSettingsDebounced } = context();
    if (!extensionSettings) return { ...DEFAULTS };
    if (!extensionSettings[MODULE_NAME]) extensionSettings[MODULE_NAME] = {};
    const settings = extensionSettings[MODULE_NAME];
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (settings[key] === undefined) settings[key] = value;
    }
    const today = new Date().toISOString().slice(0, 10);
    if (settings.usageDate !== today) {
        settings.usageDate = today;
        settings.estimatedUsed = 0;
        settings.estimatedCredits = 0;
        settings.exactCredits = 0;
        settings.promptTokens = 0;
        settings.completionTokens = 0;
        settings.savedTokens = 0;
        settings.requests = 0;
        settings.lastRequestCredits = 0;
        settings.lastRequestExact = false;
        settings.lastInputTokens = 0;
        settings.lastOutputTokens = 0;
        saveSettingsDebounced?.();
    }
    return settings;
}

function save() {
    context().saveSettingsDebounced?.();
}

function notify(message, type = 'info') {
    if (globalThis.toastr?.[type]) globalThis.toastr[type](message);
    else console.info(`[Void Quota Saver] ${message}`);
}

function normalizeNumber(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, Math.round(parsed)));
}

function normalizeDecimal(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
}

function escapeHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function estimateTokens(text) {
    if (!text) return 0;
    // Conservative local estimate for mixed Russian/English text. It is not a billing meter.
    return Math.max(1, Math.ceil(String(text).length / 4));
}

function formatCredits(value) {
    if (!Number.isFinite(value)) return '—';
    if (value >= 100) return Math.round(value).toLocaleString();
    return value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function getModelId() {
    const settings = getSettings();
    if (settings.modelOverride?.trim()) return settings.modelOverride.trim();
    const ctx = context();
    const candidates = [
        ctx.oai_settings?.openai_model,
        ctx.oai_settings?.model,
        ctx.oai_settings?.custom_model,
        ctx.chatCompletionSettings?.model,
        ctx.chatCompletionSettings?.openai_model,
        ctx.model,
        ctx.chat?.at?.(-1)?.extra?.model,
        document.querySelector('#model_openai_select')?.value,
        document.querySelector('#model_openai_select option:checked')?.value,
    ];
    return candidates.find((candidate) => typeof candidate === 'string' && candidate.trim() && candidate !== 'none')?.trim() ?? '';
}

function findModelPricing(modelId = getModelId()) {
    const settings = getSettings();
    if (settings.manualPricingEnabled && (Number(settings.manualInputRate) > 0 || Number(settings.manualOutputRate) > 0)) {
        return {
            id: modelId || 'manual-model',
            cost_type: 'per_token',
            input_multiplier: Number(settings.manualInputRate) || 0,
            output_multiplier: Number(settings.manualOutputRate) || 0,
            base_cost: Number(settings.manualBaseCost) || 0,
            manual: true,
        };
    }
    if (!modelId || !modelCatalog.length) return null;
    return modelCatalog.find((model) => model.id === modelId)
        ?? modelCatalog.find((model) => modelId.endsWith(`/${model.id}`))
        ?? modelCatalog.find((model) => model.id.endsWith(`/${modelId}`))
        ?? null;
}

function calculateCredits(inputTokens, outputTokens, model = findModelPricing()) {
    if (!model) return null;
    if (model.cost_type === 'fixed') return Number(model.base_cost ?? 0);
    const threshold = Number(model.long_context_threshold ?? 0);
    const inputRate = inputTokens > threshold && model.long_context_input_multiplier != null
        ? Number(model.long_context_input_multiplier)
        : Number(model.input_multiplier ?? model.input_rate ?? 0);
    const outputRate = inputTokens > threshold && model.long_context_output_multiplier != null
        ? Number(model.long_context_output_multiplier)
        : Number(model.output_multiplier ?? model.output_rate ?? 0);
    const baseCost = Number(model.base_cost ?? 0);
    return baseCost + (inputTokens * inputRate / 1000) + (outputTokens * outputRate / 1000);
}

async function loadModelCatalog() {
    try {
        const response = await fetch(VOID_MODELS_URL, { method: 'GET', mode: 'cors' });
        if (!response.ok) throw new Error(`VoidAI models: HTTP ${response.status}`);
        const data = await response.json();
        modelCatalog = Array.isArray(data) ? data : (data.data ?? data.models ?? []);
        updatePanel();
        updateMessageMeters();
    } catch (error) {
        console.info('[Void Quota Saver] Could not load the public VoidAI model catalog', error);
    }
}

function messageTokens(message) {
    const storedCount = Number(message?.extra?.token_count);
    if (Number.isFinite(storedCount) && storedCount > 0) return storedCount;
    const text = [
        message?.mes,
        message?.content,
        message?.reasoning,
        message?.reasoning_content,
        message?.extra?.reasoning,
        message?.extra?.reasoning_content,
    ].map(flattenPromptText).filter(Boolean).join('\n');
    return estimateTokens(text);
}

function extractUsage(payload) {
    const usage = payload?.usage ?? payload?.extra?.usage ?? payload?.extra?.api_usage ?? payload?.response?.usage ?? null;
    if (!usage) return null;
    const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
    const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
    const credits = Number(payload?.credits_used ?? usage.credits_used ?? usage.credits ?? NaN);
    return {
        inputTokens: Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : null,
        outputTokens: Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : null,
        credits: Number.isFinite(credits) ? credits : null,
    };
}

function messageFromElement(element, index, chat) {
    const id = messageId(element);
    if (id && Array.isArray(chat)) {
        const byId = chat.find((message) => String(message?.mesid ?? message?.id ?? '') === String(id));
        if (byId) return byId;
    }
    return chat?.[index] ?? { mes: element.querySelector('.mes_text')?.textContent ?? element.textContent ?? '' };
}

function updateMessageMeters() {
    const settings = getSettings();
    const elements = [...document.querySelectorAll('#chat .mes, .mes')];
    const chat = context().chat;
    elements.forEach((element, index) => {
        let meter = element.querySelector(`.${MODEL_METER_CLASS}`);
        if (!settings.showMessageMeters) {
            meter?.remove();
            return;
        }
        if (!meter) {
            meter = document.createElement('span');
            meter.className = MODEL_METER_CLASS;
            const header = element.querySelector('.mes_header');
            if (header) header.append(' ', meter);
            else element.appendChild(meter);
        }
        const message = messageFromElement(element, index, chat);
        const tokens = messageTokens(message);
        const credits = calculateCredits(tokens, 0);
        meter.textContent = credits == null
            ? `~${tokens.toLocaleString()} ток.`
            : `~${tokens.toLocaleString()} ток. · ~${formatCredits(credits)} кр.`;
        meter.title = 'Локальная оценка текста сообщения. Реальный prompt включает системные инструкции и другие поля.';
    });
}

function updateRequestMeter() {
    const settings = getSettings();
    let meter = document.getElementById(REQUEST_METER_ID);
    if (!meter) {
        const chat = document.querySelector('#chat');
        if (!chat?.parentElement) return;
        meter = document.createElement('div');
        meter.id = REQUEST_METER_ID;
        meter.className = 'vqs-request-meter';
        chat.parentElement.insertBefore(meter, chat);
    }
    const modelId = getModelId() || 'модель не определена';
    const credits = settings.lastRequestCredits > 0 ? ` · ${settings.lastRequestExact ? '=' : '≈'}${formatCredits(settings.lastRequestCredits)} кр.` : '';
    meter.textContent = settings.lastInputTokens || settings.lastOutputTokens
        ? `Последний запрос · ${settings.lastInputTokens.toLocaleString()} in + ${settings.lastOutputTokens.toLocaleString()} out${credits} · ${modelId}`
        : `Void Quota Saver · ${modelId}`;
}

function isProtected(message, index, settings) {
    if (index < settings.keepFirst) return true;
    if (message?.extra?.vqs_keep === true || message?.extra?.keep === true) return true;
    return Boolean(message?.vqs_keep === true);
}

function selectMessages(chat, settings) {
    if (!Array.isArray(chat) || !chat.length) return { selected: [], removed: 0, originalTokens: 0, selectedTokens: 0 };
    const originalTokens = chat.reduce((sum, message) => sum + messageTokens(message), 0);
    const selectedIndexes = new Set();

    chat.forEach((message, index) => {
        if (isProtected(message, index, settings)) selectedIndexes.add(index);
    });

    const targetCount = Math.max(settings.minMessages, settings.keepLast + settings.keepFirst);
    if (settings.mode === 'budget') {
        let total = 0;
        for (const index of selectedIndexes) total += messageTokens(chat[index]);
        for (let index = chat.length - 1; index >= 0; index -= 1) {
            if (selectedIndexes.has(index)) continue;
            const cost = messageTokens(chat[index]);
            if (selectedIndexes.size >= settings.minMessages && total + cost > settings.tokenBudget) continue;
            selectedIndexes.add(index);
            total += cost;
            if (total >= settings.tokenBudget) break;
        }
        // Always preserve the latest message, even when it is larger than the budget.
        selectedIndexes.add(chat.length - 1);
    } else {
        for (let index = chat.length - 1; index >= 0 && selectedIndexes.size < targetCount; index -= 1) {
            selectedIndexes.add(index);
        }
    }

    const selected = chat.filter((_, index) => selectedIndexes.has(index));
    const selectedTokens = selected.reduce((sum, message) => sum + messageTokens(message), 0);
    return { selected, removed: chat.length - selected.length, originalTokens, selectedTokens };
}

function messageId(element) {
    return element.getAttribute('mesid')
        ?? element.dataset.messageId
        ?? element.getAttribute('data-message-id');
}

function clearUiHiding() {
    document.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((element) => {
        element.classList.remove(HIDDEN_CLASS);
        delete element.dataset.vqsHidden;
    });
    document.getElementById(BANNER_ID)?.remove();
    lastHiddenCount = 0;
}

function ensureBanner(hiddenCount) {
    let banner = document.getElementById(BANNER_ID);
    if (!banner) {
        banner = document.createElement('div');
        banner.id = BANNER_ID;
        banner.className = 'vqs-banner';
        const chat = document.querySelector('#chat');
        chat?.parentElement?.insertBefore(banner, chat);
    }
    banner.textContent = '';
    banner.append(document.createTextNode(`Void Quota Saver: скрыто сообщений ${hiddenCount}. Нажмите «Показать всё», чтобы вернуть их на экран.`));
    const showButton = document.createElement('button');
    showButton.type = 'button';
    showButton.className = 'menu_button';
    showButton.textContent = 'Показать всё';
    showButton.addEventListener('click', clearUiHiding, { once: true });
    banner.append(' ', showButton);
}

function applyUiHiding(showNotification = false) {
    const settings = getSettings();
    if (!settings.enabled || !settings.hideInUi) {
        clearUiHiding();
        updateMessageMeters();
        updateRequestMeter();
        return;
    }
    const chat = context().chat;
    const result = selectMessages(chat, settings);
    const elements = [...document.querySelectorAll('#chat .mes, .mes')];
    if (!elements.length) {
        updateRequestMeter();
        return;
    }

    const idsToKeep = new Set(result.selected.map((message) => String(message?.mesid ?? message?.id ?? '')));
    let hiddenCount = 0;
    elements.forEach((element, index) => {
        const id = messageId(element);
        const keepById = id && idsToKeep.has(String(id));
        const shouldHide = id ? !keepById : index < Math.max(0, elements.length - result.selected.length);
        if (shouldHide) {
            element.classList.add(HIDDEN_CLASS);
            element.dataset.vqsHidden = '1';
            hiddenCount += 1;
        } else {
            element.classList.remove(HIDDEN_CLASS);
            delete element.dataset.vqsHidden;
        }
    });
    if (hiddenCount) ensureBanner(hiddenCount);
    else document.getElementById(BANNER_ID)?.remove();

    if (showNotification && hiddenCount && hiddenCount !== lastHiddenCount) {
        notify('Сообщения скрыты, перезагрузите страницу для того чтобы изменение вступило в силу');
    }
    lastHiddenCount = hiddenCount;
    updateMessageMeters();
    updateRequestMeter();
}

function recordUsage(promptTokens, savedTokens) {
    const settings = getSettings();
    const modelId = getModelId();
    const model = findModelPricing(modelId);
    const inputCredits = calculateCredits(promptTokens, 0, model) ?? 0;
    generationInput = { promptTokens, inputCredits, modelId, model };
    settings.promptTokens += promptTokens;
    settings.savedTokens += Math.max(0, savedTokens);
    settings.estimatedUsed += promptTokens;
    settings.estimatedCredits += inputCredits;
    settings.requests += 1;
    settings.lastInputTokens = promptTokens;
    settings.lastOutputTokens = 0;
    settings.lastRequestCredits = inputCredits;
    settings.lastRequestExact = false;
    lastRecordedRequest = {
        inputTokens: promptTokens,
        outputTokens: 0,
        credits: inputCredits,
        exactTokens: false,
        exactCredits: false,
        at: Date.now(),
        model,
    };
    save();
    updatePanel();
    updateRequestMeter();
}

function recordCompletion(payload) {
    const settings = getSettings();
    const message = payload?.mes ? payload : context().chat?.at(-1);
    const usage = extractUsage(payload);
    const tokens = usage?.outputTokens ?? messageTokens(message);
    const model = generationInput?.model ?? findModelPricing();
    const estimatedOutputCredits = calculateCredits(0, tokens, model) ?? 0;
    const exactCredits = usage?.credits;
    if (lastRecordedRequest?.exactTokens && Date.now() - lastRecordedRequest.at < 15000) {
        updateRequestMeter();
        updateMessageMeters();
        return;
    }
    settings.completionTokens += tokens;
    settings.estimatedUsed += tokens;
    settings.lastOutputTokens = tokens;
    if (exactCredits != null) {
        settings.estimatedCredits = Math.max(0, settings.estimatedCredits - (generationInput?.inputCredits ?? 0) + exactCredits);
        settings.exactCredits += exactCredits;
        settings.lastRequestCredits = exactCredits;
        settings.lastRequestExact = true;
    } else {
        settings.estimatedCredits += estimatedOutputCredits;
        settings.lastRequestCredits = (generationInput?.inputCredits ?? 0) + estimatedOutputCredits;
        settings.lastRequestExact = false;
    }
    lastRecordedRequest = {
        inputTokens: lastRecordedRequest?.inputTokens ?? 0,
        outputTokens: tokens,
        credits: settings.lastRequestCredits,
        exactTokens: false,
        exactCredits: exactCredits != null,
        at: Date.now(),
    };
    save();
    updatePanel();
    updateRequestMeter();
    updateMessageMeters();
    generationInput = null;
}

function parseJsonBody(body) {
    if (typeof body !== 'string' || !body.trim()) return null;
    try {
        return JSON.parse(body);
    } catch {
        return null;
    }
}

function flattenPromptText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(flattenPromptText).filter(Boolean).join('\n');
    if (typeof value === 'object') {
        return [value.text, value.content, value.reasoning, value.reasoning_content, value.input]
            .map(flattenPromptText)
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

function estimateRequestInputTokens(body) {
    if (!body) return 0;
    const parts = [];
    if (body.system) parts.push(flattenPromptText(body.system));
    if (body.prompt) parts.push(flattenPromptText(body.prompt));
    if (body.input) parts.push(flattenPromptText(body.input));
    if (body.messages) parts.push(flattenPromptText(body.messages));
    if (body.tools) parts.push(JSON.stringify(body.tools));
    if (body.functions) parts.push(JSON.stringify(body.functions));
    const text = parts.filter(Boolean).join('\n');
    return estimateTokens(text);
}

async function readRequestMeta(input, init) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const url = typeof input === 'string' ? input : input?.url ?? '';
    const method = String(init?.method ?? request?.method ?? 'GET').toUpperCase();
    let headers;
    try {
        headers = new Headers(init?.headers ?? request?.headers ?? {});
    } catch {
        headers = new Headers();
    }
    let body = init?.body;
    if (body === undefined && request && method !== 'GET' && method !== 'HEAD') {
        try {
            body = await request.clone().text();
        } catch {
            body = undefined;
        }
    }
    const bodyText = typeof body === 'string' ? body : '';
    const bodyJson = parseJsonBody(bodyText);
    return {
        url: String(url),
        method,
        bodyJson,
        model: bodyJson?.model ?? '',
        inputTokensEstimate: estimateRequestInputTokens(bodyJson),
        authorization: headers.get('authorization') ?? headers.get('x-api-key') ?? '',
    };
}

function isVoidRequest(meta) {
    if (!meta || meta.method === 'GET' || meta.method === 'HEAD') return false;
    if (/\/v1\/(models|usage\/|messages\/count_tokens)/i.test(meta.url)) return false;
    if (/api\.voidai\.app\/v1/i.test(meta.url)) return true;
    const configuredUrl = [
        context().oai_settings?.custom_url,
        context().oai_settings?.api_url,
        context().chatCompletionSettings?.endpoint,
    ].filter(Boolean).join(' ');
    if (/voidai\.app/i.test(configuredUrl) && /\/api\//i.test(meta.url)) return true;
    return Boolean(meta.bodyJson?.messages && findModelPricing(meta.model));
}

function recordRequestShape(meta) {
    const inputTokens = Number(meta?.inputTokensEstimate ?? 0);
    if (!inputTokens) return;
    const settings = getSettings();
    const previous = lastRecordedRequest && Date.now() - lastRecordedRequest.at < 15000
        ? lastRecordedRequest
        : null;
    const model = findModelPricing(meta.model) ?? previous?.model ?? findModelPricing();
    const inputCredits = calculateCredits(inputTokens, 0, model) ?? 0;
    const inputDelta = inputTokens - (previous?.inputTokens ?? 0);
    const creditsDelta = inputCredits - (previous?.credits ?? 0);
    settings.promptTokens += inputDelta;
    settings.estimatedUsed += inputDelta;
    settings.estimatedCredits = Math.max(0, settings.estimatedCredits + creditsDelta);
    if (!previous) settings.requests += 1;
    settings.lastInputTokens = inputTokens;
    settings.lastRequestCredits = inputCredits;
    settings.lastRequestExact = false;
    lastRecordedRequest = {
        inputTokens,
        outputTokens: previous?.outputTokens ?? 0,
        credits: inputCredits,
        exactTokens: false,
        exactCredits: false,
        at: Date.now(),
        model,
    };
    save();
    updatePanel();
    updateRequestMeter();
}

function parseSseUsage(text) {
    let result = {};
    let outputText = '';
    let reasoningText = '';
    for (const line of String(text).split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        try {
            const payload = JSON.parse(raw);
            const usage = extractUsage(payload);
            if (usage) result = { ...result, ...usage };
            if (payload.id) result.id = payload.id;
            if (payload.model) result.model = payload.model;
            if (payload.credits_used != null) result.credits = Number(payload.credits_used);
            if (payload.void_billing?.charged_micro != null) result.credits = Number(payload.void_billing.charged_micro) / 1000000;
            const delta = payload.choices?.[0]?.delta ?? payload.choices?.[0]?.message ?? payload.output_text ?? payload;
            if (typeof delta?.content === 'string') outputText += delta.content;
            if (typeof delta?.reasoning_content === 'string') reasoningText += delta.reasoning_content;
            if (typeof delta?.reasoning === 'string') reasoningText += delta.reasoning;
        } catch {
            // Ignore non-JSON SSE lines and continue to the final usage block.
        }
    }
    const observedOutputTokens = estimateTokens(outputText) + estimateTokens(reasoningText);
    if (observedOutputTokens) result.outputTokens = result.outputTokens ?? observedOutputTokens;
    return result;
}

async function lookupExactUsage(meta, id) {
    if (!originalFetch || !meta.authorization || !/^https?:\/\/api\.voidai\.app\/v1/i.test(meta.url) || !id) return null;
    try {
        const response = await originalFetch(`https://api.voidai.app/v1/usage/${encodeURIComponent(id)}`, {
            method: 'GET',
            headers: meta.authorization.toLowerCase().startsWith('bearer ')
                ? { Authorization: meta.authorization }
                : { 'x-api-key': meta.authorization },
        });
        if (!response.ok) return null;
        const data = await response.json();
        const usage = data.usage ?? {};
        return {
            inputTokens: Number(usage.input_tokens ?? 0) || null,
            outputTokens: Number(usage.output_tokens ?? 0) || null,
            credits: Number(data.credits_used ?? NaN),
            model: data.model,
        };
    } catch {
        return null;
    }
}

function recordNetworkUsage(usageInfo) {
    const settings = getSettings();
    const previous = lastRecordedRequest && Date.now() - lastRecordedRequest.at < 15000
        ? lastRecordedRequest
        : null;
    const inputTokens = Number(usageInfo.inputTokens ?? previous?.inputTokens ?? 0);
    const outputTokens = Number(usageInfo.outputTokens ?? previous?.outputTokens ?? 0);
    const model = findModelPricing(usageInfo.model) ?? previous?.model ?? findModelPricing();
    const calculatedCredits = calculateCredits(inputTokens, outputTokens, model);
    const credits = Number.isFinite(usageInfo.credits) ? usageInfo.credits : calculatedCredits;
    if (!inputTokens && !outputTokens && credits == null) return;

    const inputDelta = inputTokens - (previous?.inputTokens ?? 0);
    const outputDelta = outputTokens - (previous?.outputTokens ?? 0);
    const creditsDelta = credits == null ? 0 : credits - (previous?.credits ?? 0);
    settings.promptTokens += inputDelta;
    settings.completionTokens += outputDelta;
    settings.estimatedUsed += inputDelta + outputDelta;
    if (!previous) settings.requests += 1;
    settings.estimatedCredits = Math.max(0, settings.estimatedCredits + creditsDelta);
    if (Number.isFinite(usageInfo.credits)) settings.exactCredits += previous?.exactCredits ? 0 : usageInfo.credits;
    settings.lastInputTokens = inputTokens;
    settings.lastOutputTokens = outputTokens;
    settings.lastRequestCredits = credits ?? 0;
    settings.lastRequestExact = Number.isFinite(usageInfo.credits);
    lastRecordedRequest = {
        inputTokens,
        outputTokens,
        credits: credits ?? 0,
        exactTokens: true,
        exactCredits: Number.isFinite(usageInfo.credits),
        at: Date.now(),
        model,
    };
    save();
    updatePanel();
    updateRequestMeter();
    updateMessageMeters();
}

function estimateResponseOutputTokens(payload) {
    const choice = payload?.choices?.[0]?.message ?? payload?.choices?.[0]?.delta ?? payload;
    const text = [choice?.content, choice?.reasoning, choice?.reasoning_content, payload?.output_text]
        .map(flattenPromptText)
        .filter(Boolean)
        .join('\n');
    return estimateTokens(text);
}

async function observeVoidResponse(meta, response) {
    if (!response?.clone) return;
    const contentType = response.headers.get('content-type') ?? '';
    let parsed = null;
    try {
        const copy = response.clone();
        if (contentType.includes('text/event-stream')) parsed = parseSseUsage(await copy.text());
        else if (contentType.includes('json')) parsed = await copy.json();
        else return;
    } catch {
        return;
    }
    const nested = parsed?.response ?? parsed?.data ?? parsed;
    const usage = extractUsage(nested) ?? extractUsage(parsed) ?? {};
    const id = nested?.id ?? parsed?.id ?? response.headers.get('x-request-id') ?? '';
    const creditsHeader = response.headers.get('x-void-credits-charged') ?? response.headers.get('x-credits-used');
    let usageInfo = {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens ?? (parsed?.outputTokens || estimateResponseOutputTokens(nested)),
        credits: creditsHeader != null ? Number(creditsHeader) : usage.credits,
        model: nested?.model ?? parsed?.model ?? meta.model,
    };
    if (!Number.isFinite(usageInfo.credits) && id) {
        const exact = await lookupExactUsage(meta, id);
        if (exact) usageInfo = { ...usageInfo, ...exact };
    }
    if (usageInfo.inputTokens || usageInfo.outputTokens || Number.isFinite(usageInfo.credits)) recordNetworkUsage(usageInfo);
}

function installNetworkObserver() {
    if (networkObserverInstalled || typeof globalThis.fetch !== 'function') return;
    networkObserverInstalled = true;
    originalFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async function voidQuotaSaverFetch(input, init) {
        const response = await originalFetch(input, init);
        try {
            const meta = await readRequestMeta(input, init);
            if (isVoidRequest(meta)) {
                recordRequestShape(meta);
                void observeVoidResponse(meta, response);
            }
        } catch (error) {
            console.info('[Void Quota Saver] Response observer skipped', error);
        }
        return response;
    };
}

function buildFilteredChat(chat, settings) {
    const result = selectMessages(chat, settings);
    return result;
}

// SillyTavern calls this global before a generation request. The original chat is restored shortly after
// prompt construction so the saved chat remains intact.
globalThis.voidQuotaSaverInterceptor = async function voidQuotaSaverInterceptor(chat) {
    const settings = getSettings();
    if (!Array.isArray(chat) || (!settings.enabled && !settings.showMessageMeters)) return;

    const original = chat.slice();
    const result = settings.enabled
        ? buildFilteredChat(chat, settings)
        : {
            selected: chat,
            removed: 0,
            originalTokens: chat.reduce((sum, message) => sum + messageTokens(message), 0),
            selectedTokens: chat.reduce((sum, message) => sum + messageTokens(message), 0),
        };
    recordUsage(result.selectedTokens, result.originalTokens - result.selectedTokens);
    if (!settings.enabled || result.removed <= 0) return;

    chat.splice(0, chat.length, ...result.selected.map((message) => structuredClone(message)));
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
        // Keep messages that SillyTavern appended while the request was running.
        const additions = chat.filter((message) => !original.includes(message));
        chat.splice(0, chat.length, ...original, ...additions);
    }, 750);
};

function help(text) {
    const safeText = escapeHtml(text);
    return `<span class="vqs-help" tabindex="0" title="${safeText}" data-tip="${safeText}" aria-label="${safeText}">?</span>`;
}

function settingLabel(label, explanation) {
    return `<span class="vqs-label">${label} ${help(explanation)}</span>`;
}

function settingInput(id, label, value, type = 'number', min = '', max = '', explanation = '') {
    return `<label class="vqs-row">${settingLabel(label, explanation)}<input id="${id}" type="${type}" value="${escapeHtml(value)}"${type === 'number' ? ' step="any"' : ''}${min !== '' ? ` min="${min}"` : ''}${max !== '' ? ` max="${max}"` : ''}></label>`;
}

function panelMarkup(settings) {
    const modelId = getModelId() || 'модель не определена';
    const quotaText = settings.dailyCreditsQuota > 0
        ? `${formatCredits(settings.estimatedCredits)} / ${formatCredits(settings.dailyCreditsQuota)} кр. · ${settings.estimatedUsed.toLocaleString()} токенов`
        : `${formatCredits(settings.estimatedCredits)} кр. · ${settings.estimatedUsed.toLocaleString()} токенов за сегодня`;
    return `<div class="inline-drawer vqs-settings">
        <div class="inline-drawer-toggle inline-drawer-header vqs-header"><div class="vqs-brand"><span class="vqs-logo">✦</span><span><b>Void Quota Saver</b><small>Понятный счётчик расхода</small></span></div><span class="vqs-pill">VoidAI</span><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
        <div class="inline-drawer-content">
            <div class="vqs-summary"><div><small>Потрачено сегодня</small><strong id="vqs_usage">${quotaText}</strong></div><div class="vqs-model-state" id="vqs_model_state">Модель: ${modelId}</div></div>
            <div class="vqs-section-title">Счётчик</div>
            <label class="vqs-row vqs-check">${settingLabel('Включить экономию контекста', 'Если включить, старые реплики будут временно убраны из нового запроса. Сам чат останется целым.') }<input id="vqs_enabled" type="checkbox" ${settings.enabled ? 'checked' : ''}></label>
            <label class="vqs-row vqs-check">${settingLabel('Скрывать старые сообщения', 'Сообщения исчезнут только с экрана. Нажмите «Показать всё», чтобы вернуть их.') }<input id="vqs_hide_ui" type="checkbox" ${settings.hideInUi ? 'checked' : ''}></label>
            <label class="vqs-row vqs-check">${settingLabel('Показывать счётчик на каждом сообщении', 'Добавляет маленькую подпись с примерным количеством токенов рядом с каждой репликой.') }<input id="vqs_show_meters" type="checkbox" ${settings.showMessageMeters ? 'checked' : ''}></label>
            <label class="vqs-row">${settingLabel('Модель VoidAI', 'Напишите точное имя модели, например claude-sonnet-4-6. Пустое поле означает «определить автоматически».') }<input id="vqs_model_override" type="text" value="${escapeHtml(settings.modelOverride)}" placeholder="автоматически"></label>
            <div class="vqs-section-title">Мои цены модели</div>
            <label class="vqs-row vqs-check">${settingLabel('Использовать цены, которые я ввёл руками', 'Включите этот пункт, если хотите считать по своей модели без загрузки цен из каталога.') }<input id="vqs_manual_pricing" type="checkbox" ${settings.manualPricingEnabled ? 'checked' : ''}></label>
            ${settingInput('vqs_manual_input_rate', 'Input, credits за 1 000 токенов', settings.manualInputRate, 'number', '0', '100000000', 'Сколько credits стоит 1 000 токенов текста, который отправляется модели. Если не знаете, поставьте 0 и посмотрите цену на сайте VoidAI.')}
            ${settingInput('vqs_manual_output_rate', 'Output, credits за 1 000 токенов', settings.manualOutputRate, 'number', '0', '100000000', 'Сколько credits стоит 1 000 токенов ответа модели. Обычно эта цена выше input.')}
            ${settingInput('vqs_manual_base_cost', 'Фиксированная добавка', settings.manualBaseCost, 'number', '0', '100000000', 'Дополнительная плата за сам запрос. Для обычных текстовых моделей обычно оставьте 0.')}
            <div class="vqs-section-title">Экономия контекста</div>
            <label class="vqs-row">${settingLabel('Режим отбора', 'Выберите, сколько старых сообщений оставить модели. Для обычного RP начните с «Последние сообщения».') }<select id="vqs_mode"><option value="messages" ${settings.mode === 'messages' ? 'selected' : ''}>Последние сообщения</option><option value="budget" ${settings.mode === 'budget' ? 'selected' : ''}>Бюджет токенов</option></select></label>
            ${settingInput('vqs_keep_last', 'Оставлять последних сообщений', settings.keepLast, 'number', '1', '200', 'Сколько самых свежих реплик модель увидит. Например, 12 означает примерно последние 6 обменов.')}
            ${settingInput('vqs_keep_first', 'Оставлять первых сообщений', settings.keepFirst, 'number', '0', '20', 'Первые реплики часто содержат знакомство и важные правила. Обычно оставляйте 2.')}
            ${settingInput('vqs_min_messages', 'Минимум сообщений', settings.minMessages, 'number', '2', '200', 'Защита от слишком короткого контекста. Даже при экономии останется хотя бы это количество сообщений.')}
            ${settingInput('vqs_budget', 'Бюджет контекста, токены', settings.tokenBudget, 'number', '256', '200000', 'В режиме «Бюджет токенов» расширение будет брать самые свежие сообщения, пока не приблизится к этому числу.')}
            ${settingInput('vqs_daily_credits_quota', 'Дневная квота, credits', settings.dailyCreditsQuota, 'number', '0', '1000000000', 'Введите дневной лимит из вашего тарифа. Ноль означает, что лимит не показывается.')}
            <div class="vqs-actions"><button id="vqs_apply" class="vqs-primary">Применить экономию</button><button id="vqs_reset" class="vqs-secondary">Сбросить счётчик</button></div>
            <p class="vqs-note">Знак ≈ означает расчёт по вашим ценам. Знак = означает, что VoidAI прислал точную сумму.</p>
        </div>
    </div>`;
}

function updatePanel() {
    const settings = getSettings();
    const usage = settings.dailyCreditsQuota > 0
        ? `${formatCredits(settings.estimatedCredits)} / ${formatCredits(settings.dailyCreditsQuota)} кр. · ${settings.estimatedUsed.toLocaleString()} токенов`
        : `${formatCredits(settings.estimatedCredits)} кр. · ${settings.estimatedUsed.toLocaleString()} токенов за сегодня`;
    const element = document.getElementById('vqs_usage');
    if (element) element.textContent = usage;
    const modelState = document.getElementById('vqs_model_state');
    if (modelState) modelState.textContent = `${settings.manualPricingEnabled ? 'Ручные цены' : 'Автоцены'} · ${getModelId() || 'модель не определена'}`;
}

function wirePanel() {
    const settings = getSettings();
    const set = (key, value) => { settings[key] = value; save(); updatePanel(); applyUiHiding(false); };
    document.getElementById('vqs_enabled')?.addEventListener('change', (event) => set('enabled', event.target.checked));
    document.getElementById('vqs_hide_ui')?.addEventListener('change', (event) => set('hideInUi', event.target.checked));
    document.getElementById('vqs_show_meters')?.addEventListener('change', (event) => set('showMessageMeters', event.target.checked));
    document.getElementById('vqs_model_override')?.addEventListener('change', (event) => set('modelOverride', event.target.value.trim()));
    document.getElementById('vqs_manual_pricing')?.addEventListener('change', (event) => set('manualPricingEnabled', event.target.checked));
    document.getElementById('vqs_mode')?.addEventListener('change', (event) => set('mode', event.target.value));
    [['vqs_manual_input_rate', 'manualInputRate', 0, 100000000, true], ['vqs_manual_output_rate', 'manualOutputRate', 0, 100000000, true], ['vqs_manual_base_cost', 'manualBaseCost', 0, 100000000, true], ['vqs_keep_last', 'keepLast', 1, 200, false], ['vqs_keep_first', 'keepFirst', 0, 20, false], ['vqs_min_messages', 'minMessages', 2, 200, false], ['vqs_budget', 'tokenBudget', 256, 200000, false], ['vqs_daily_credits_quota', 'dailyCreditsQuota', 0, 1000000000, false]].forEach(([id, key, min, max, decimal]) => {
        document.getElementById(id)?.addEventListener('change', (event) => set(key, decimal ? normalizeDecimal(event.target.value, settings[key], min, max) : normalizeNumber(event.target.value, settings[key], min, max)));
    });
    document.getElementById('vqs_apply')?.addEventListener('click', () => applyUiHiding(true));
    document.getElementById('vqs_reset')?.addEventListener('click', () => {
        settings.estimatedUsed = 0;
        settings.estimatedCredits = 0;
        settings.exactCredits = 0;
        settings.promptTokens = 0;
        settings.completionTokens = 0;
        settings.savedTokens = 0;
        settings.requests = 0;
        settings.lastRequestCredits = 0;
        settings.lastRequestExact = false;
        settings.lastInputTokens = 0;
        settings.lastOutputTokens = 0;
        settings.usageDate = new Date().toISOString().slice(0, 10);
        save();
        updatePanel();
    });
}

function mountSettings() {
    if (settingsPanel || !document.body) return;
    const target = document.querySelector('#extensions_settings2, #extensions_settings');
    if (!target) return;
    settingsPanel = document.createElement('div');
    settingsPanel.id = 'vqs_settings_panel';
    settingsPanel.innerHTML = panelMarkup(getSettings());
    target.appendChild(settingsPanel);
    wirePanel();
}

function bindEvents() {
    const { eventSource, event_types } = context();
    if (!eventSource?.on) return;
    const on = (name, handler) => eventSource.on(event_types?.[name] ?? name, handler);
    ['APP_READY', 'CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'GENERATION_ENDED'].forEach((name) => on(name, (data) => {
        if (name === 'MESSAGE_RECEIVED') recordCompletion(data);
        window.setTimeout(() => applyUiHiding(false), 80);
        updatePanel();
    }));
    on('APP_READY', () => window.setTimeout(mountSettings, 0));
}

function observeChat() {
    const observer = new MutationObserver(() => {
        if (getSettings().enabled && getSettings().hideInUi) window.setTimeout(() => applyUiHiding(false), 50);
    });
    const chat = document.querySelector('#chat');
    if (chat) observer.observe(chat, { childList: true });
}

function initialize() {
    getSettings();
    installNetworkObserver();
    bindEvents();
    mountSettings();
    observeChat();
    loadModelCatalog();
    window.setTimeout(() => applyUiHiding(false), 300);
}

initialize();

export function onActivate() {
    initialize();
}
