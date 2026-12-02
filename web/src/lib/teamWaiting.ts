// Someone who can't be shared with yet: what's shared (an item, or a live
// code's share) is encrypted to their key, which exists once they sign in to OTPilot 2.0 (after accepting
// the invitation). They're listed, disabled, saying why (same words as the
// extension's shareView.js).
export const NOT_SET_UP = "can't add yet: hasn't signed in to OTPilot 2.0"
export const INVITED = "invited: can't add until they accept and sign in to OTPilot 2.0"
export const WAITING_NOTE = "Greyed out: they can't be added yet. What you share with someone is encrypted to a key they get when they sign in to OTPilot 2.0 (after accepting the invitation). Once they do, add them here."
