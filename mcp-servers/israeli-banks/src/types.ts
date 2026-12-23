/**
 * Israeli Bank Scrapers Types
 *
 * Based on israeli-bank-scrapers package. Also carries the per-provider
 * credential-field registry (`CREDENTIAL_FIELDS`) and 1Password item-name
 * resolution (`resolveCredentialItemName`).
 */

/** Supported provider/company types */
export type ProviderType =
  | 'hapoalim'
  | 'leumi'
  | 'discount'
  | 'mercantile'
  | 'mizrahi'
  | 'otsarHahayal'
  | 'beinleumi'
  | 'union'
  | 'visaCal'
  | 'max'
  | 'isracard'
  | 'amex'
  | 'oneZero'
  | 'massad'
  | 'yahav'
  | 'behatsdaa'
  | 'beyahadBishvilha';

/** Credentials required by different providers */
export interface HapoalimCredentials {
  userCode: string;
  password: string;
}

export interface LeumiCredentials {
  username: string;
  password: string;
}

export interface DiscountCredentials {
  id: string;
  password: string;
  num: string;
}

export interface MaxCredentials {
  username: string;
  password: string;
}

export interface VisaCalCredentials {
  username: string;
  password: string;
}

export interface IsracardCredentials {
  id: string;
  card6Digits: string;
  password: string;
}

export interface OneZeroCredentials {
  email: string;
  password: string;
  otpLongTermToken: string;
}

/** Union type for all credential types */
export type ProviderCredentials =
  | HapoalimCredentials
  | LeumiCredentials
  | DiscountCredentials
  | MaxCredentials
  | VisaCalCredentials
  | IsracardCredentials
  | OneZeroCredentials;

/** Transaction status */
export type TransactionStatus = 'completed' | 'pending';

/** Transaction type */
export type TransactionType = 'normal' | 'installments';

/** Installment information */
export interface Installment {
  number: number;
  total: number;
}

/** Transaction from the scraper */
export interface ScrapedTransaction {
  type: TransactionType;
  date: string;
  processedDate: string;
  originalAmount: number;
  originalCurrency: string;
  chargedAmount: number;
  chargedCurrency?: string;
  description: string;
  memo?: string;
  installments?: Installment;
  status: TransactionStatus;
  identifier?: string;
  /** Category from the provider (Hebrew) */
  category?: string;
}

/**
 * One bill of a card, as the card company reports it (patch hunks 8 and 9, decision 0163).
 * The sums are the provider's raw values (a number or text, in the shekel, dollar and euro
 * columns); they are parsed where they are used, never here.
 */
export interface ScrapedBill {
  /** The day the bill is charged to the bank account, as an ISO instant (like `processedDate`). */
  billingDate: string;
  shekel: unknown;
  dollar: unknown;
  euro: unknown;
}

/**
 * A charge Isracard debited straight to the bank account outside the monthly bill, which the
 * bill's sum leaves out (patch hunk 8, decision 0163). The date is the bank debit day as an ISO
 * instant; the sum is the provider's raw `paymentSum`, parsed where it is used.
 */
export interface ScrapedOffCycleDebit {
  date: string;
  shekel: unknown;
}

/** Account from the scraper */
export interface ScrapedAccount {
  accountNumber: string;
  balance?: number;
  /** The balance's own "as of" instant (ISO); the library returns it at runtime. */
  balanceDate?: string;
  txns: ScrapedTransaction[];
  /**
   * The card's bills: Isracard and Amex, every bill seen across the fetched months (once per
   * billing date); Visa Cal, its one upcoming bill from the card-level frame only. The library
   * returns it at runtime; absent on other providers.
   */
  bills?: ScrapedBill[];
  /** Isracard and Amex only: the off-cycle debits across the fetched months, once per date and sum. */
  offCycleDebits?: ScrapedOffCycleDebit[];
  /** How many rows dated after the requested end the client left out; absent when none. */
  rowsAfterEnd?: number;
}

/**
 * What the bank's login request carried, with no value in it (`login-check.ts`, DECISIONS #96).
 * Set only for a provider with a known login request (Visa Cal) whose page opened.
 */
export interface LoginCheckResult {
  /** The login POST was sent. */
  submitted: boolean;
  /** Every saved value was, exactly, in the body. Absent: the body was unreadable. */
  matchesSaved?: boolean;
  /** The login POST's response status. Absent: no response was seen. */
  status?: number;
}

/** Scraper result on success */
export interface ScraperSuccessResult {
  success: true;
  accounts: ScrapedAccount[];
  loginCheck?: LoginCheckResult;
}

/**
 * Scraper error types. `twoFactorRetrieverMissing`: a saved OneZero token was refused, so the
 * login needs a new code (patch hunk 4's mapIdentityError, DECISIONS #94).
 */
export type ScraperErrorType =
  | 'invalidPassword'
  | 'changePassword'
  | 'timeout'
  | 'generic'
  | 'general'
  | 'twoFactorRetrieverMissing';

/** Scraper result on failure */
export interface ScraperFailureResult {
  success: false;
  errorType: ScraperErrorType;
  errorMessage: string;
  loginCheck?: LoginCheckResult;
  /** What the library threw, when it threw instead of reporting a failure: its stack and causes. */
  thrown?: unknown;
}

/** Union type for scraper results */
export type ScraperResult = ScraperSuccessResult | ScraperFailureResult;

/** Credential field requirements for each provider (1Password field names) */
export const CREDENTIAL_FIELDS: Record<ProviderType, string[]> = {
  hapoalim: ['userCode', 'password'],
  leumi: ['username', 'password'],
  discount: ['id', 'password', 'num'],
  mercantile: ['id', 'password', 'num'],
  mizrahi: ['username', 'password'],
  otsarHahayal: ['username', 'password'],
  beinleumi: ['username', 'password'],
  union: ['username', 'password'],
  visaCal: ['username', 'password'],
  max: ['username', 'password'],
  isracard: ['id', 'card6Digits', 'password'],
  amex: ['id', 'card6Digits', 'password'],
  oneZero: ['email', 'password', 'otpLongTermToken'],
  massad: ['username', 'password'],
  yahav: ['username', 'password', 'nationalID'],
  behatsdaa: ['id', 'password'],
  beyahadBishvilha: ['id', 'password'],
};

/** Default 1Password item name for each provider */
const DEFAULT_ITEM_NAMES: Record<ProviderType, string> = {
  hapoalim: 'Hapoalim',
  leumi: 'Leumi',
  discount: 'Discount',
  mercantile: 'Mercantile',
  mizrahi: 'Mizrahi',
  otsarHahayal: 'OtsarHahayal',
  beinleumi: 'Beinleumi',
  union: 'Union',
  visaCal: 'CAL',
  max: 'Max',
  isracard: 'Isracard',
  amex: 'Amex',
  oneZero: 'OneZero',
  massad: 'Massad',
  yahav: 'Yahav',
  behatsdaa: 'Behatsdaa',
  beyahadBishvilha: 'BeyahadBishvilha',
};

/**
 * Resolve the 1Password item name for a provider.
 *
 * @param provider - The provider type
 * @param customItemName - Optional custom 1Password item name (for multiple accounts)
 * @returns customItemName if given, else the provider's default item name
 */
export function resolveCredentialItemName(provider: ProviderType, customItemName?: string): string {
  return customItemName ?? DEFAULT_ITEM_NAMES[provider];
}
