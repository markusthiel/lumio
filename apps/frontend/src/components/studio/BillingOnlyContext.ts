"use client";

import { createContext, useContext } from "react";

/** True inside the studio frame while the studio is suspended by billing. */
export const BillingOnlyContext = createContext(false);
export const useBillingOnly = () => useContext(BillingOnlyContext);
