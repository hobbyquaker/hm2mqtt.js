/**
 * The alarm areas of openccu-lite's alarm addon (lite-addon-alarm): its interface `Alarm` has one
 * device per area, `area-<key>` of type `ALARM-AREA`, whose channel `:1` (`ALARM_AREA`) carries the
 * area's state and takes the commands. Home Assistant gets each area as an `alarm_control_panel`.
 * Pure: names, tables and the meaning of a refusal, no I/O.
 *
 * The addon decides what a write may do: arming, disarming, silencing and acknowledging are refused
 * (fault -6, "... not allowed for this source") unless the area's switch "Scharf/Unscharf über
 * lite-rpc erlauben" is on - off for a new area; arming is refused over sensors that are not in
 * order ("not ready: ...") and at the other level while armed ("armed at another level"). A panic
 * alarm is never refused.
 */

/** the interface of the alarm addon */
export const ALARM_INTERFACE = 'Alarm';
/** the channel type of an area's value channel */
export const AREA_CHANNEL_TYPE = 'ALARM_AREA';

/** STATE's values 0..5, as Home Assistant's alarm_control_panel names them (one to one) */
export const HA_STATES = ['disarmed', 'arming', 'armed_home', 'armed_away', 'pending', 'triggered'];

/** Home Assistant's commands -> ARM's value (DISARMED, PERIMETER, FULL) */
export const HA_COMMANDS = {DISARM: 0, ARM_HOME: 1, ARM_AWAY: 2};

/** the switch a refused command needs, as the addon names it (de, en) */
export const SWITCH_DE = 'Scharf/Unscharf über lite-rpc erlauben';
export const SWITCH_EN = 'Allow arming and disarming over lite-rpc';

/** STATE's value template: the HA state from the index */
export function stateTemplate(int) {
    return `{{ ${JSON.stringify(HA_STATES)}[${int}] }}`;
}

/** the command template: Home Assistant's action -> ARM's value; anything else renders nothing */
export const COMMAND_TEMPLATE =
    "{{ {'DISARM': 0, 'ARM_HOME': 1, 'ARM_AWAY': 2}[action] if action in ('DISARM', 'ARM_HOME', 'ARM_AWAY') else '' }}";

/**
 * What a refused write means, from the interface's fault: the area's switch is off, it is not
 * ready (the sensors in the way), it is armed at the other level, or it is gone.
 * @param {Error} error with faultCode/faultString where the interface answered
 * @returns {{reason: 'switch'|'not-ready'|'armed'|'unknown-area', text: string} | null} null: not a refusal
 */
export function refusal(error) {
    const text = String((error && (error.faultString || error.message)) || error || '').replace(/^XML-RPC fault: /, '');
    // the interface's words: "<DATAPOINT> of area-<key>: <the engine's refusal>"
    const reason = text.replace(/^[A-Z_]+ of area-\S+: /, '');
    if (/not allowed for this source/.test(text)) {
        return {reason: 'switch', text: reason};
    }
    if (/not ready/.test(text)) {
        return {reason: 'not-ready', text: reason};
    }
    if (/armed at another level/.test(text)) {
        return {reason: 'armed', text: reason};
    }
    if ((error && error.faultCode === -2) || /no such area/.test(text)) {
        return {reason: 'unknown-area', text: reason};
    }
    return null;
}

/**
 * The warning for a refused command: the engine's reason and, for the switch, what to switch on
 * and where.
 * @param {string} datapoint ARM, SILENCE, ...
 * @param {*} value what was written
 * @param {string} areaName
 * @param {{reason: string, text: string}} refused
 * @returns {string}
 */
export function refusalMessage(datapoint, value, areaName, refused) {
    const what = datapoint === 'ARM' ? `ARM ${JSON.stringify(value)}` : datapoint;
    const head = `alarm area "${areaName}": ${what} refused - `;
    if (refused.reason === 'switch') {
        return (
            head +
            `the area does not let lite-rpc clients arm, disarm, silence or acknowledge. Switch on "${SWITCH_DE}" ` +
            `(${SWITCH_EN}) in the alarm addon: Bereiche → ${areaName} → ${SWITCH_DE}`
        );
    }
    return head + refused.text;
}
