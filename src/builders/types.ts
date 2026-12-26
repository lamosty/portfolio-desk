export type NhtsaOperatorMaturity = {
    referenceStart: string | null;
    referenceThrough: string;
    referenceMonths: number;
    cohorts: number;
    meanMonthlyReports: number | null;
    medianLag90Months: number | null;
    lag90Months: number | null;
    canFlag: boolean;
    lagDistribution: Record<string, number>;
};
export type Count = {
    date: string;
    // One-based original log row replaced by an append-only WARN calendar-date correction.
    replacesRow?: number;
    calendarDates?: true;
    source: string;
    entity: string;
    metric: string;
    value: number;
    rawPath: string;
    collectedAt: string;
    department?: string;
    id?: string;
    title?: string;
    url?: string;
    watched?: boolean;
    employer?: string;
    effectiveDate?: string;
    detail?: string;
    mode?: "driverless" | "drivered" | "unsplit";
    inputRawPaths?: string[];
    fileDate?: string;
    nhtsaMaturity?: NhtsaOperatorMaturity;
};
export type Company = {
    name: string;
    aliases: string[];
    board?: {
        kind: "greenhouse" | "lever" | "ashby";
        slug: string;
    };
    appId?: string;
};
export type Config = {
    companies: Company[];
    autonomousEmployers: string[];
    warn: {
        californiaPage: string;
        texasUrl: string;
        cadenceDays: number;
    };
    cpuc: {
        page: string;
        entity: string;
        carrierId: string;
        archivePattern?: string;
        cadenceDays: number;
    };
    nhtsa: {
        urls: string[];
        cadenceDays: number;
    };
    blog: {
        url: string;
        entity: string;
    };
    apps: {
        url: string;
    };
};
export type Observation = Omit<Count, "source" | "rawPath" | "collectedAt">;
export type Flag = {
    source: string;
    entity: string;
    metric: string;
    reason: string;
    before: number;
    after: number;
    beforeDates: string[];
    afterDate: string;
    rawPaths: string[];
    shortBaseline?: boolean;
    provisional?: boolean;
    completenessLagMonths?: number;
    title?: string;
    detail?: string;
    mode?: Count["mode"];
};
