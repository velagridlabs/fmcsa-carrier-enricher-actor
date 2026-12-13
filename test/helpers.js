export const ASOF = new Date('2026-12-08T12:00:00Z');

/** Synthetic census row in the live az4n-8mr2 shape (all values are strings, blanks omitted). */
export const censusRow = (overrides = {}) => ({
    dot_number: '264184',
    legal_name: 'EXAMPLE CARRIERS INC',
    status_code: 'A',
    carrier_operation: 'A',
    docket1prefix: 'MC',
    docket1: '133655',
    docket1_status_code: 'A',
    phy_street: '100 MAIN STREET',
    phy_city: 'GREEN BAY',
    phy_state: 'WI',
    phone: '8005550100',
    email_address: 'Ops@Example-Carriers.com',
    power_units: '50',
    total_drivers: '60',
    mcs150_date: '20260130',
    add_date: '19850830',
    safety_rating: 'S',
    ...overrides,
});

export const insuranceRow = (overrides = {}) => ({
    docket_number: 'MC133655',
    usdot_number: '264184',
    ins_form_code: 'BMC-91X',
    ins_type_code: '1',
    ins_class_code: 'P',
    max_cov_amount: '1000000.00',
    underl_lim_amount: '0.00',
    policy_no: 'P-1',
    effective_date: '20250101',
    insurance_company_name: 'Example Insurance Co',
    trans_date: '20250101',
    ...overrides,
});

/** Fake Socrata client: `handlers[dataset]` is an array of rows, an Error, or a function. */
export function fakeClient(handlers = {}) {
    const calls = [];
    return {
        calls,
        async query(dataset, params) {
            calls.push({ dataset, params });
            const handler = handlers[dataset] ?? [];
            if (handler instanceof Error) throw handler;
            return typeof handler === 'function' ? handler(params) : handler;
        },
    };
}

/** Declared in the dataset schema, but written only when deltaMode is on. */
export const DELTA_COLUMNS = ['changeType', 'changedFields', 'changes', 'changeSummary'];
