import { createContext, useContext } from 'react';

/**
 * C8 / D3: whether the signed-in HR user has uploaded a signature (their own status only), shared by the HR area's
 * warning and the signature page, so a successful upload clears the warning at once. `unknown` until read (or when it
 * cannot be read): no warning is shown then.
 */
export interface HrSignatureStatus {
  status: 'unknown' | 'missing' | 'present';
  refresh: () => void;
}

export const HrSignatureStatusContext = createContext<HrSignatureStatus>({
  status: 'unknown',
  refresh: () => {},
});

export const useHrSignatureStatus = () => useContext(HrSignatureStatusContext);
