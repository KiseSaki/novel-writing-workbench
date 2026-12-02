export const proofVoiceChannel = 'reading:voice'
export const proofSpeechLimit = 900

export type ProofVoice = {
  available: () => Promise<boolean>
  synthesize: (text: string) => Promise<string>
  stop: () => Promise<void>
}
