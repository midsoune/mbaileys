
// .
"use strict"

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const parseJsonObject = value => {
    if (isObject(value)) {
        return value
    }
    if (typeof value !== 'string') {
        return null
    }
    try {
        const parsed = JSON.parse(value)
        return isObject(parsed) ? parsed : null
    }
    catch (error) {
        if (error instanceof SyntaxError) {
            return null
        }
        throw error
    }
}

const extractFlowFormData = (flowResponse, params) => {
    const formData = {}
    for (const screen of Array.isArray(flowResponse?.response) ? flowResponse.response : []) {
        for (const component of screen?.components || []) {
            const name = component?.name
            if (!name) {
                continue
            }
            if (params[name] !== undefined) {
                formData[name] = params[name]
            }
            const value = component.componentData?.componentValue ?? component.value
            if (value !== undefined) {
                formData[name] = value
            }
        }
    }
    return formData
}

const getNativeFlowResponse = message => {
    const content = message?.message || message
    return content?.interactiveResponseMessage?.nativeFlowResponseMessage ||
        content?.nativeFlowResponseMessage ||
        null
}

const parseNativeFlowResponse = message => {
    const response = getNativeFlowResponse(message)
    if (!response) {
        return null
    }
    const params = parseJsonObject(response.paramsJson)
    if (!params) {
        return null
    }
    const flowParams = parseJsonObject(params.wa_flow_response_params || params.waFlowResponseParams) || {}
    const flowResponse = parseJsonObject(flowParams.response_message || flowParams.responseMessage) || {}
    const actionPayload = parseJsonObject(params.flow_action_payload || params.flowActionPayload) || {}
    const formData = extractFlowFormData(flowResponse, params)
    const flowToken = params.flow_token || params.flowToken
    const flowTokenPayload = typeof flowToken === 'string' ? parseJsonObject(flowToken) : null
    const data = params.data || params.response || params.form_data || params.formData || actionPayload.data || formData

    return {
        name: response.name || '',
        version: response.version,
        paramsJson: response.paramsJson || '',
        params,
        isFlow: response.name === 'galaxy_message' || response.name === 'flow' ||
            !!(params.flow_id || params.flow_token || params.flow_message_version),
        flowId: params.flow_id || params.flowId || flowParams.flow_id || flowParams.flowId,
        flowToken,
        flowTokenPayload: flowTokenPayload || undefined,
        flowName: flowParams.flow_name || flowParams.flowName,
        flowTitle: flowParams.title,
        flowCreationSource: flowParams.flow_creation_source || flowParams.flowCreationSource,
        screen: params.screen || actionPayload.screen,
        action: params.flow_action || params.flowAction || actionPayload.action,
        actionPayload,
        data,
        flowResponse: Object.keys(flowResponse).length ? flowResponse : undefined,
        screens: flowResponse.screens || [],
        formData,
        buttonId: params.id || params.button_id || params.buttonId,
        displayText: params.display_text || params.displayText,
        raw: response
    }
}

const parseWhatsAppFlowResponse = message => {
    const response = parseNativeFlowResponse(message)
    return response?.isFlow ? response : null
}

const parseWhatsAppFeedbackResponse = message => {
    const response = parseWhatsAppFlowResponse(message)
    if (!response) {
        return null
    }
    const { satisfaction_level, question_answered, improvement_suggestion } = response.formData
    if (satisfaction_level === undefined && question_answered === undefined && improvement_suggestion === undefined) {
        return null
    }
    return {
        ...response,
        feedback: {
            satisfactionLevel: satisfaction_level,
            questionAnswered: question_answered,
            improvementSuggestion: improvement_suggestion
        }
    }
}

const buildWhatsAppFlowButton = ({
    flowId,
    flowToken,
    cta = 'Open form',
    action = 'navigate',
    actionPayload,
    flowMessageVersion = '3',
    metadata,
    name = 'galaxy_message'
} = {}) => {
    if (typeof flowId !== 'string' || !flowId.trim()) {
        throw new TypeError('flowId must be a non-empty string.')
    }
    if (typeof flowToken !== 'string' || !flowToken.trim()) {
        throw new TypeError('flowToken must be a non-empty string.')
    }
    return {
        name,
        flow_message_version: String(flowMessageVersion),
        flow_token: flowToken,
        flow_id: flowId,
        flow_cta: String(cta),
        flow_action: action,
        ...(actionPayload ? { flow_action_payload: actionPayload } : {}),
        ...(metadata ? { flow_metadata: metadata } : {})
    }
}

const makeWhatsAppFlowButton = flow => ({
    name: flow?.nativeFlowName || 'galaxy_message',
    buttonParamsJson: JSON.stringify(buildWhatsAppFlowButton(flow))
})

const buildBookingConfirmationButton = ({ location, startDatetime, endDatetime, email } = {}) => {
    if (typeof location !== 'string' || !location.trim()) {
        throw new TypeError('location is required for a booking confirmation.')
    }
    for (const [name, value] of [['startDatetime', startDatetime], ['endDatetime', endDatetime]]) {
        if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) {
            throw new TypeError(`${name} must be a valid ISO-8601 datetime.`)
        }
        if (!/(Z|[+-]\d{2}:\d{2})$/i.test(value)) {
            throw new TypeError(`${name} must include an explicit timezone.`)
        }
    }
    if (Date.parse(endDatetime) <= Date.parse(startDatetime)) {
        throw new TypeError('endDatetime must be later than startDatetime.')
    }
    if (email !== undefined && typeof email !== 'string') {
        throw new TypeError('email must be a string when provided.')
    }
    return {
        name: 'booking_confirmation',
        buttonParamsJson: JSON.stringify({
            location,
            start_datetime: startDatetime,
            end_datetime: endDatetime,
            ...(email ? { email } : {})
        })
    }
}

const buildRequestContactInfoButton = ({ buttonParams } = {}) => {
    if (buttonParams === undefined) {
        return { name: 'request_contact_info' }
    }
    if (!isObject(buttonParams)) {
        throw new TypeError('buttonParams must be an object when provided.')
    }
    const serialized = JSON.stringify(buttonParams)
    return serialized === '{}'
        ? { name: 'request_contact_info' }
        : { name: 'request_contact_info', buttonParamsJson: serialized }
}

module.exports = {
    parseNativeFlowResponse,
    parseWhatsAppFlowResponse,
    parseWhatsAppFeedbackResponse,
    buildWhatsAppFlowButton,
    makeWhatsAppFlowButton,
    buildBookingConfirmationButton,
    buildRequestContactInfoButton
}
