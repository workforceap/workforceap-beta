/**
 * What members are told before a voice session starts. Any surface that saves
 * its transcript must show {@link VOICE_TRANSCRIPT_SAVED_NOTICE}.
 */
export const VOICE_PROVIDER_NOTICE =
  'By starting, you send microphone audio, the live transcript, and this tool\'s session context to ElevenLabs, our voice provider. Do not share passwords, Social Security numbers, or financial account details.';

export const VOICE_TRANSCRIPT_SAVED_NOTICE =
  'If a transcript is captured, WorkforceAP saves it to your AI history and uses it to update coach memory; it may also email the transcript to configured WorkforceAP support recipients.';
