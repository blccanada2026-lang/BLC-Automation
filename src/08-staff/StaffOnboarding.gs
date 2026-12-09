// ============================================================
// StaffOnboarding.gs — BLC Nexus T8 Staff Management
// src/08-staff/StaffOnboarding.gs
//
// LOAD ORDER: T8. Loads after all T0–T7 files.
// DEPENDENCIES: Config (T0), Identifiers (T0), DAL (T1),
//               RBAC (T2), Logger (T3)
//
// ╔══════════════════════════════════════════════════════════╗
// ║  Complete staff lifecycle management:                   ║
// ║                                                         ║
// ║  onboardStaff(actorEmail, payload)                      ║
// ║    1. Validates all required fields                     ║
// ║    2. Writes DIM_STAFF_ROSTER (profile + pay config)    ║
// ║    3. Writes DIM_STAFF_BANKING (OFX/wire transfer info) ║
// ║    4. Returns { personCode, isNew }                     ║
// ║                                                         ║
// ║  generateContract(actorEmail, personCode)               ║
// ║    1. Loads staff + banking details                     ║
// ║    2. Creates Google Doc contractor agreement           ║
// ║    3. Writes DIM_STAFF_CONTRACTS metadata               ║
// ║    4. Returns { contractId, docUrl, docTitle }          ║
// ║                                                         ║
// ║  getStaffList(actorEmail)                               ║
// ║    → All active staff enriched with contract/banking    ║
// ║      status (not the sensitive details themselves)      ║
// ║                                                         ║
// ║  getBankingDetails(actorEmail, personCode)              ║
// ║    → CEO only: full banking record for a staff member   ║
// ║                                                         ║
// ║  Permission: ADMIN_CONFIG (CEO + ADMIN roles)           ║
// ║  Banking view: PAYROLL_RUN (CEO only)                   ║
// ╚══════════════════════════════════════════════════════════╝
//
// OFX FIELD GUIDE (India staff):
//   account_holder_name → MUST match bank records exactly (OFX compliance)
//   account_number      → Savings/Current account number
//   ifsc_code           → 11-character branch code (e.g. HDFC0001234)
//   account_type        → Savings / Current / NRE / NRO
//   purpose_of_payment  → "Contract services payment" (default)
//
// OFX FIELD GUIDE (International / Canada):
//   swift_bic           → 8 or 11 character SWIFT/BIC code
//   iban                → International Bank Account Number
//   routing_number      → US: 9-digit ABA routing number
//   institution_number  → Canada: 3-digit bank code
//   transit_number      → Canada: 5-digit branch code
//
// CONTRACT FOLDER:
//   Contracts are saved to a Drive folder named 'BLC Contractor Agreements'.
//   If the folder doesn't exist it is created automatically.
//
// CALL PATTERN:
//   StaffOnboarding.onboardStaff('raj.nair@bluelotuscanada.ca', payload);
//   StaffOnboarding.generateContract('raj.nair@...', 'DS5');
// ============================================================

var StaffOnboarding = (function () {

  var MODULE = 'StaffOnboarding';

  // Single source of truth for onboardable roles — onboardStaff() and
  // onboardStaffRow_() (the bulk-import row processor) previously each
  // carried their own independently duplicated copy of this exact list
  // (found in Investigation 2, PAYROLL_AUTOMATION_ARCHITECTURE.md §2.2c).
  // Both now reference this one constant.
  var VALID_ONBOARD_ROLES_ = { DESIGNER: 1, QC: 1, TEAM_LEAD: 1, PM: 1, CEO: 1, ADMIN: 1, HR_ACCOUNTING: 1 };

  // Max welcome emails per bulkOnboardStaff() run — safety net under the
  // daily Gmail send quota, not a business rule.
  var BULK_EMAIL_CAP_ = 50;

  // ── Folder name for generated contracts in Google Drive ─────
  var CONTRACT_FOLDER_NAME = 'BLC Contractor Agreements';

  // ============================================================
  // SECTION 1: onboardStaff
  //
  // Writes (or updates) DIM_STAFF_ROSTER + DIM_STAFF_BANKING.
  // Idempotent: if person_code already exists, existing rows
  // are NOT modified — returns isNew=false as a signal.
  // ============================================================

  /**
   * @param {string} actorEmail
   * @param {Object} payload
   *   Required:
   *     person_code, name, email, role
   *     pay_currency, pay_design, pay_qc
   *     effective_from
   *   Optional:
   *     supervisor_code, pm_code, bonus_eligible, notes
   *   Banking (all optional at onboarding — can be added later):
   *     account_holder_name, bank_name, bank_country, bank_branch,
   *     bank_address, account_number, account_type,
   *     ifsc_code, swift_bic, iban, routing_number,
   *     institution_number, transit_number,
   *     purpose_of_payment, ofx_recipient_id
   *
   * @returns {{ personCode: string, isNew: boolean }}
   */
  function onboardStaff(actorEmail, payload) {
    // ── Auth ──────────────────────────────────────────────────
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    // ── Validate required fields ──────────────────────────────
    var required = ['person_code', 'name', 'email', 'role', 'pay_currency',
                    'pay_design', 'pay_qc', 'effective_from'];
    for (var i = 0; i < required.length; i++) {
      if (!payload[required[i]] && payload[required[i]] !== 0) {
        throw new Error('StaffOnboarding: missing required field: ' + required[i]);
      }
    }

    var personCode = String(payload.person_code).trim().toUpperCase();
    var role       = String(payload.role).trim().toUpperCase();

    if (!VALID_ONBOARD_ROLES_[role]) {
      throw new Error('StaffOnboarding: invalid role "' + role + '". Must be: ' + Object.keys(VALID_ONBOARD_ROLES_).join(', '));
    }

    var validCurrencies = { INR: 1, CAD: 1, USD: 1 };
    var payCurrency = String(payload.pay_currency).trim().toUpperCase();
    if (!validCurrencies[payCurrency]) {
      throw new Error('StaffOnboarding: invalid pay_currency "' + payCurrency + '". Must be INR, CAD, or USD.');
    }

    // ── Check if person_code already exists ───────────────────
    var existing;
    try {
      existing = DAL.readWhere(
        Config.TABLES.DIM_STAFF_ROSTER,
        { person_code: personCode },
        { callerModule: MODULE }
      );
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') existing = [];
      else throw e;
    }

    var isNew = !existing || existing.length === 0;

    if (!isNew) {
      // Ensure the existing row is active — migration replay writes rows without active='TRUE'.
      var existingActive = String((existing[0] || {}).active || '').toUpperCase();
      if (existingActive !== 'TRUE') {
        DAL.updateWhere(
          Config.TABLES.DIM_STAFF_ROSTER,
          { person_code: personCode },
          { active: 'TRUE' },
          { callerModule: MODULE }
        );
        Logger.info('STAFF_ACTIVATED', {
          module: MODULE, message: 'Set active=TRUE on existing row', person_code: personCode
        });
      } else {
        Logger.warn('STAFF_ONBOARD_EXISTS', {
          module:      MODULE,
          message:     'person_code already exists in DIM_STAFF_ROSTER — skipping roster write',
          person_code: personCode
        });
      }
    } else {
      // ── Write DIM_STAFF_ROSTER ─────────────────────────────
      var rosterRow = {
        person_code:     personCode,
        name:            String(payload.name).trim(),
        email:           String(payload.email).trim().toLowerCase(),
        role:            role,
        supervisor_code: String(payload.supervisor_code || '').trim(),
        pm_code:         String(payload.pm_code         || '').trim(),
        pay_currency:    payCurrency,
        pay_design:      parseFloat(payload.pay_design) || 0,
        pay_qc:          parseFloat(payload.pay_qc)     || 0,
        bonus_eligible:  payload.bonus_eligible === true || payload.bonus_eligible === 'TRUE' ? 'TRUE' : 'FALSE',
        active:          'TRUE',
        effective_from:  String(payload.effective_from).trim(),
        effective_to:    ''
      };

      DAL.appendRow(Config.TABLES.DIM_STAFF_ROSTER, rosterRow, { callerModule: MODULE });

      Logger.info('STAFF_ONBOARDED', {
        module:      MODULE,
        message:     'Staff member added to DIM_STAFF_ROSTER',
        person_code: personCode,
        role:        role,
        actor:       actorEmail
      });

      // Best-effort welcome email (StaffOnboardingMailer.gs) — only for
      // genuinely new staff, never on re-activation of an existing row.
      // Never allowed to fail the onboarding write itself; see that
      // file's own try/catch.
      sendNewStaffOnboardingEmail_(personCode);
    }

    // ── Write DIM_STAFF_BANKING (if banking fields provided) ──
    var hasBankingData = payload.account_number || payload.iban || payload.ifsc_code || payload.swift_bic;

    if (hasBankingData) {
      // Check for existing banking row
      var existingBanking;
      try {
        existingBanking = DAL.readWhere(
          Config.TABLES.DIM_STAFF_BANKING,
          { person_code: personCode },
          { callerModule: MODULE }
        );
      } catch (e) {
        if (e.code === 'SHEET_NOT_FOUND') existingBanking = [];
        else throw e;
      }

      if (existingBanking && existingBanking.length > 0) {
        Logger.warn('STAFF_BANKING_EXISTS', {
          module:      MODULE,
          message:     'Banking record already exists — skipping banking write. Use updateBanking() to change.',
          person_code: personCode
        });
      } else {
        var bankingRow = {
          person_code:         personCode,
          account_holder_name: String(payload.account_holder_name || payload.name || '').trim(),
          bank_name:           String(payload.bank_name           || '').trim(),
          bank_country:        String(payload.bank_country        || 'India').trim(),
          bank_branch:         String(payload.bank_branch         || '').trim(),
          bank_address:        String(payload.bank_address        || '').trim(),
          account_number:      String(payload.account_number      || '').trim(),
          account_type:        String(payload.account_type        || 'Savings').trim(),
          ifsc_code:           String(payload.ifsc_code           || '').trim().toUpperCase(),
          swift_bic:           String(payload.swift_bic           || '').trim().toUpperCase(),
          iban:                String(payload.iban                || '').trim().toUpperCase(),
          routing_number:      String(payload.routing_number      || '').trim(),
          institution_number:  String(payload.institution_number  || '').trim(),
          transit_number:      String(payload.transit_number      || '').trim(),
          currency:            payCurrency,
          purpose_of_payment:  String(payload.purpose_of_payment  || 'Contract services payment').trim(),
          ofx_recipient_id:    String(payload.ofx_recipient_id    || '').trim(),
          active:              'TRUE',
          created_at:          new Date().toISOString(),
          notes:               String(payload.banking_notes       || '').trim()
        };

        DAL.appendRow(Config.TABLES.DIM_STAFF_BANKING, bankingRow, { callerModule: MODULE });

        Logger.info('STAFF_BANKING_SAVED', {
          module:      MODULE,
          message:     'Banking details saved to DIM_STAFF_BANKING',
          person_code: personCode,
          bank_country: bankingRow.bank_country
        });
      }
    }

    return { personCode: personCode, isNew: isNew };
  }

  // ============================================================
  // SECTION 2: generateContract
  //
  // Creates a Google Doc Independent Contractor Agreement.
  // Saves the document to the 'BLC Contractor Agreements' Drive folder.
  // Writes metadata to DIM_STAFF_CONTRACTS.
  // ============================================================

  /**
   * @param {string} actorEmail  CEO or Admin
   * @param {string} personCode
   * @param {Object} [options]
   * @param {string} [options.startDate]      Default: today
   * @param {string} [options.jurisdiction]   Default: 'Province of Saskatchewan, Canada'
   * @returns {{ contractId: string, docUrl: string, docTitle: string }}
   */
  function generateContract(actorEmail, personCode, options) {
    options = options || {};

    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    // ── Load staff record ─────────────────────────────────────
    var staffRows;
    try {
      staffRows = DAL.readWhere(
        Config.TABLES.DIM_STAFF_ROSTER,
        { person_code: personCode },
        { callerModule: MODULE }
      );
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') staffRows = [];
      else throw e;
    }

    if (!staffRows || staffRows.length === 0) {
      throw new Error('No staff record found for person_code: ' + personCode);
    }

    var staff = staffRows[0];

    // ── Contract metadata ─────────────────────────────────────
    var today        = new Date();
    var contractDate = today.toLocaleDateString('en-CA');   // YYYY-MM-DD
    var startDate    = options.startDate || String(staff.effective_from || contractDate);
    var jurisdiction = options.jurisdiction || 'Province of Saskatchewan, Canada';
    var rate         = parseFloat(staff.pay_design) || 0;
    var rateCurrency = String(staff.pay_currency || 'INR').toUpperCase();
    var contractId   = 'CON-' + personCode + '-' + today.getFullYear() + String(today.getMonth() + 1).padStart(2, '0');
    var docTitle     = 'BLC Contractor Agreement — ' + staff.name + ' — ' + startDate;

    // ── Build Google Doc ──────────────────────────────────────
    var docUrl = buildContractDocument_(staff, {
      contractId:   contractId,
      contractDate: contractDate,
      startDate:    startDate,
      jurisdiction: jurisdiction,
      rate:         rate,
      rateCurrency: rateCurrency,
      docTitle:     docTitle
    });

    // ── Save contract metadata ────────────────────────────────
    var contractRow = {
      contract_id:   contractId,
      person_code:   personCode,
      contract_type: 'INDEPENDENT_CONTRACTOR',
      jurisdiction:  jurisdiction,
      start_date:    startDate,
      end_date:      '',
      rate:          rate,
      rate_currency: rateCurrency,
      rate_period:   'HOURLY',
      doc_title:     docTitle,
      doc_url:       docUrl,
      status:        'DRAFT',
      generated_at:  new Date().toISOString(),
      generated_by:  actor.personCode || actorEmail,
      notes:         ''
    };

    DAL.appendRow(Config.TABLES.DIM_STAFF_CONTRACTS, contractRow, { callerModule: MODULE });

    Logger.info('CONTRACT_GENERATED', {
      module:      MODULE,
      message:     'Contractor agreement generated',
      person_code: personCode,
      contract_id: contractId,
      doc_url:     docUrl
    });

    return { contractId: contractId, docUrl: docUrl, docTitle: docTitle };
  }

  // ============================================================
  // SECTION 3: buildContractDocument_ (private)
  //
  // Creates the Google Doc using DocumentApp.
  // Returns the document URL.
  // ============================================================

  function buildContractDocument_(staff, meta) {
    var doc  = DocumentApp.create(meta.docTitle);
    var body = doc.getBody();

    // ── Styles ────────────────────────────────────────────────
    var H1 = DocumentApp.ParagraphHeading.HEADING1;
    var H2 = DocumentApp.ParagraphHeading.HEADING2;
    var H3 = DocumentApp.ParagraphHeading.HEADING3;
    var NORMAL = DocumentApp.ParagraphHeading.NORMAL;

    function addHeading(text, level) {
      return body.appendParagraph(text).setHeading(level);
    }

    function addPara(text) {
      return body.appendParagraph(text).setHeading(NORMAL);
    }

    function addBlank() {
      body.appendParagraph('');
    }

    // ── TITLE ─────────────────────────────────────────────────
    addHeading('INDEPENDENT CONTRACTOR AGREEMENT', H1)
      .setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    addBlank();

    // ── PREAMBLE ──────────────────────────────────────────────
    addPara('This Independent Contractor Agreement ("Agreement") is made and entered into ' +
            'as of ' + meta.contractDate + ' between:');
    addBlank();

    addHeading('COMPANY', H3);
    addPara('Blue Lotus Consulting Corporation');
    addPara('(hereinafter referred to as "Company")');
    addBlank();

    addHeading('CONTRACTOR', H3);
    addPara(staff.name);
    addPara('Email: ' + (staff.email || ''));
    addPara('(hereinafter referred to as "Contractor")');
    addBlank();

    addPara('WHEREAS, the Company desires to retain the professional services of the Contractor; and');
    addPara('WHEREAS, the Contractor desires to provide such services under the terms and conditions set forth herein;');
    addBlank();
    addPara('NOW, THEREFORE, in consideration of the mutual covenants contained herein, the parties agree as follows:');
    addBlank();

    // ── SECTION 1: SERVICES ───────────────────────────────────
    addHeading('1. SERVICES', H2);
    addPara('1.1  The Contractor agrees to provide structural design, drafting, and related technical services ' +
            'as assigned by the Company from time to time ("Services"). The Contractor\'s designated role is: ' +
            staff.role + '.');
    addPara('1.2  Services shall be performed remotely and submitted digitally via the Company\'s project ' +
            'management system (BLC Nexus).');
    addPara('1.3  The Contractor shall maintain the quality standards and turnaround times as communicated ' +
            'by the Company or its designees.');
    addPara('1.4  The Contractor shall log all hours in the Company\'s time-tracking system. Only logged ' +
            'and approved hours shall be compensated.');
    addBlank();

    // ── SECTION 2: COMPENSATION ───────────────────────────────
    addHeading('2. COMPENSATION', H2);
    addPara('2.1  The Company shall pay the Contractor at the following rates for Services rendered:');
    addPara('       Design work:  ' + meta.rate + ' ' + meta.rateCurrency + ' per hour');
    addPara('       QC work:      ' + (parseFloat(staff.pay_qc) || 0) + ' ' + meta.rateCurrency + ' per hour');
    addPara('2.2  All compensation is expressed in ' + meta.rateCurrency + '.');
    addPara('2.3  The Contractor shall also be eligible for a supervisor bonus (if applicable) ' +
            'as per the Company\'s current compensation policy.');
    addBlank();

    // ── SECTION 3: PAYMENT SCHEDULE ───────────────────────────
    addHeading('3. PAYMENT SCHEDULE AND METHOD', H2);
    addPara('3.1  Payments shall be made within fifteen (15) calendar days following the end of each calendar month.');
    addPara('3.2  The Company shall process payment after the Contractor has reviewed and confirmed ' +
            'their monthly payout statement in the BLC Portal.');
    addPara('3.3  Payments shall be made via international bank transfer to the Contractor\'s designated account ' +
            'as recorded in the Company\'s payment system.');
    addPara('3.4  The Company shall use commercially reasonable efforts to process transfers promptly via OFX, ' +
            'Wise, or a similar licensed international payment platform.');
    addPara('3.5  Bank transfer fees, if any, shall be borne by the Contractor.');
    addBlank();

    // ── SECTION 4: IP ─────────────────────────────────────────
    addHeading('4. INTELLECTUAL PROPERTY', H2);
    addPara('4.1  All work product, deliverables, designs, drawings, models, documents, and materials ' +
            'created by the Contractor in the course of performing Services ("Work Product") shall be the ' +
            'exclusive property of the Company and its clients from the moment of creation.');
    addPara('4.2  The Contractor hereby irrevocably assigns to the Company all intellectual property rights ' +
            'in and to the Work Product, including all copyrights, design rights, and related rights.');
    addPara('4.3  The Contractor shall not retain copies of Work Product beyond what is strictly necessary ' +
            'to perform the Services, and shall securely delete or return all materials upon request or termination.');
    addBlank();

    // ── SECTION 5: CONFIDENTIALITY ────────────────────────────
    addHeading('5. CONFIDENTIALITY', H2);
    addPara('5.1  The Contractor agrees to keep strictly confidential all information regarding the Company\'s ' +
            'clients, projects, pricing, business operations, and proprietary systems ("Confidential Information").');
    addPara('5.2  The Contractor shall not disclose client names, project details, rates, or any Confidential ' +
            'Information to any third party, including family members and other contractors.');
    addPara('5.3  This obligation of confidentiality shall survive the termination of this Agreement ' +
            'for a period of three (3) years.');
    addPara('5.4  The Contractor shall promptly notify the Company of any actual or suspected breach ' +
            'of confidentiality.');
    addBlank();

    // ── SECTION 6: INDEPENDENT CONTRACTOR ────────────────────
    addHeading('6. INDEPENDENT CONTRACTOR STATUS', H2);
    addPara('6.1  The Contractor is an independent contractor and not an employee, agent, or partner of the Company. ' +
            'Nothing in this Agreement creates an employment relationship.');
    addPara('6.2  The Contractor shall be solely responsible for all taxes, provident fund contributions, ' +
            'insurance, and statutory obligations applicable in their jurisdiction of residence.');
    addPara('6.3  The Contractor shall use their own equipment, software, internet connection, and workspace. ' +
            'The Company shall not provide tools or equipment unless expressly agreed in writing.');
    addPara('6.4  The Contractor may engage in other work, provided it does not conflict with the interests ' +
            'of the Company or its clients, and does not impair the timely delivery of Services.');
    addBlank();

    // ── SECTION 7: STANDARDS OF WORK ─────────────────────────
    addHeading('7. STANDARDS OF WORK AND QUALITY', H2);
    addPara('7.1  All Services shall be performed in a professional, competent, and timely manner.');
    addPara('7.2  Work shall comply with applicable building codes, structural standards, and the Company\'s ' +
            'quality guidelines as updated from time to time.');
    addPara('7.3  The Contractor shall participate in quality review (QC) processes as required and shall ' +
            'address rework requests promptly at no additional charge where the error is attributable ' +
            'to the Contractor.');
    addBlank();

    // ── SECTION 8: TERM AND TERMINATION ──────────────────────
    addHeading('8. TERM AND TERMINATION', H2);
    addPara('8.1  This Agreement commences on ' + meta.startDate + ' and continues indefinitely until terminated ' +
            'in accordance with this section.');
    addPara('8.2  Either party may terminate this Agreement by providing thirty (30) calendar days\' written notice ' +
            'to the other party.');
    addPara('8.3  The Company may terminate this Agreement immediately, without notice, for cause. Cause includes ' +
            'but is not limited to: material breach of confidentiality, failure to meet quality standards after ' +
            'notice, misconduct, or fraudulent time reporting.');
    addPara('8.4  Upon termination, the Contractor shall: (a) immediately cease all Services; (b) return or ' +
            'securely destroy all Company and client materials; and (c) submit a final invoice for approved hours ' +
            'up to the termination date.');
    addBlank();

    // ── SECTION 9: NON-SOLICITATION ──────────────────────────
    addHeading('9. NON-SOLICITATION', H2);
    addPara('9.1  During the term of this Agreement and for six (6) months following its termination, the ' +
            'Contractor shall not directly or indirectly solicit the Company\'s clients, employees, or other ' +
            'contractors for similar or competing services.');
    addBlank();

    // ── SECTION 10: LIMITATION OF LIABILITY ──────────────────
    addHeading('10. LIMITATION OF LIABILITY', H2);
    addPara('10.1  The Company\'s aggregate liability to the Contractor under or in connection with this Agreement ' +
            'shall not exceed the total amounts paid to the Contractor in the three (3) calendar months preceding ' +
            'the event giving rise to the claim.');
    addPara('10.2  Neither party shall be liable for indirect, consequential, or punitive damages.');
    addBlank();

    // ── SECTION 11: GOVERNING LAW ─────────────────────────────
    addHeading('11. GOVERNING LAW AND DISPUTE RESOLUTION', H2);
    addPara('11.1  This Agreement shall be governed by and construed in accordance with the laws of the ' +
            meta.jurisdiction + ', without regard to its conflict of law provisions.');
    addPara('11.2  Any dispute arising under or in connection with this Agreement shall first be addressed ' +
            'through good-faith negotiation. If unresolved within thirty (30) days, the dispute shall be ' +
            'referred to binding arbitration in ' + meta.jurisdiction + '.');
    addBlank();

    // ── SECTION 12: ENTIRE AGREEMENT ─────────────────────────
    addHeading('12. GENERAL PROVISIONS', H2);
    addPara('12.1  This Agreement constitutes the entire agreement between the parties with respect to its ' +
            'subject matter and supersedes all prior agreements and understandings.');
    addPara('12.2  Any amendment to this Agreement must be in writing and signed by authorised representatives ' +
            'of both parties.');
    addPara('12.3  If any provision of this Agreement is found to be unenforceable, the remaining provisions ' +
            'shall continue in full force.');
    addPara('12.4  This Agreement may be executed in counterparts, including electronically.');
    addBlank();

    // ── SIGNATURES ────────────────────────────────────────────
    addHeading('SIGNATURES', H2);
    addBlank();
    addPara('IN WITNESS WHEREOF, the parties have executed this Agreement as of ' + meta.contractDate + '.');
    addBlank();

    addPara('BLUE LOTUS CONSULTING CORPORATION');
    addBlank();
    addPara('Signature:  ___________________________________');
    addPara('Name:       Raj Nair');
    addPara('Title:      Chief Executive Officer');
    addPara('Date:       ___________________________________');
    addBlank();
    addBlank();

    addPara('CONTRACTOR');
    addBlank();
    addPara('Signature:  ___________________________________');
    addPara('Name:       ' + staff.name);
    addPara('Date:       ___________________________________');
    addBlank();

    // ── APPENDIX A: Contract Reference ───────────────────────
    addBlank();
    addPara('───────────────────────────────────────────────────────');
    addPara('Contract Reference: ' + meta.contractId);
    addPara('Generated:         ' + meta.contractDate);
    addPara('Person Code:       ' + staff.person_code);
    addPara('Role:              ' + staff.role);

    doc.saveAndClose();

    // ── Move to BLC Contracts folder ──────────────────────────
    try {
      var folder = getOrCreateContractFolder_();
      var file   = DriveApp.getFileById(doc.getId());
      folder.addFile(file);
      DriveApp.getRootFolder().removeFile(file);
    } catch (driveErr) {
      Logger.warn('CONTRACT_FOLDER_ERROR', {
        module:  MODULE,
        message: 'Could not move contract to BLC folder — stays in root Drive',
        error:   driveErr.message
      });
    }

    return doc.getUrl();
  }

  // ── Get or create the BLC Contractor Agreements Drive folder ─

  function getOrCreateContractFolder_() {
    var folders = DriveApp.getFoldersByName(CONTRACT_FOLDER_NAME);
    if (folders.hasNext()) return folders.next();
    return DriveApp.createFolder(CONTRACT_FOLDER_NAME);
  }

  // ============================================================
  // SECTION 4: getStaffList
  //
  // Returns all active staff with their contract + banking status
  // (no sensitive banking details — just a status flag).
  // ============================================================

  /**
   * @param {string} actorEmail
   * @returns {Object[]}  Array of staff summary objects
   */
  function getStaffList(actorEmail) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    // ── Load staff ────────────────────────────────────────────
    var staffRows;
    try {
      staffRows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }

    // ── Load contract status map { personCode → latest contract } ─
    var contractMap = {};
    try {
      var contractRows = DAL.readAll(Config.TABLES.DIM_STAFF_CONTRACTS, { callerModule: MODULE });
      for (var c = 0; c < contractRows.length; c++) {
        var crow = contractRows[c];
        var code = String(crow.person_code || '');
        // Keep latest (last generated_at wins)
        if (!contractMap[code] || crow.generated_at > contractMap[code].generated_at) {
          contractMap[code] = {
            contract_id:  crow.contract_id,
            status:       crow.status,
            generated_at: crow.generated_at,
            doc_url:      crow.doc_url
          };
        }
      }
    } catch (e) { /* table may not exist yet */ }

    // ── Load banking status map (boolean — not the details) ───
    var bankingMap = {};
    try {
      var bankingRows = DAL.readAll(Config.TABLES.DIM_STAFF_BANKING, { callerModule: MODULE });
      for (var b = 0; b < bankingRows.length; b++) {
        var brow = bankingRows[b];
        var bcode = String(brow.person_code || '');
        if (String(brow.active || '').toUpperCase() === 'TRUE') {
          bankingMap[bcode] = true;
        }
      }
    } catch (e) { /* table may not exist yet */ }

    // ── Build result ──────────────────────────────────────────
    var result = [];
    for (var i = 0; i < staffRows.length; i++) {
      var row = staffRows[i];
      if (String(row.active || '').toUpperCase() !== 'TRUE') continue;

      var code     = String(row.person_code || '');
      var contract = contractMap[code];

      var staffEntry = {
        person_code:     code,
        name:            String(row.name          || code),
        email:           String(row.email         || ''),
        role:            String(row.role          || ''),
        supervisor_code: String(row.supervisor_code || ''),
        pm_code:         String(row.pm_code       || ''),
        bonus_eligible:  String(row.bonus_eligible || '') === 'TRUE',
        effective_from:  String(row.effective_from  || ''),
        has_banking:     !!bankingMap[code],
        contract_status: contract ? contract.status : 'NONE',
        contract_url:    contract ? contract.doc_url : '',
        contract_id:     contract ? contract.contract_id : ''
      };
      if (actor.role === 'CEO') {
        staffEntry.pay_currency = String(row.pay_currency || 'INR');
        staffEntry.pay_design   = parseFloat(row.pay_design) || 0;
        staffEntry.pay_qc       = parseFloat(row.pay_qc)     || 0;
      }
      result.push(staffEntry);
    }

    // Sort: by role hierarchy then name
    var roleOrder = { CEO: 0, ADMIN: 1, PM: 2, TEAM_LEAD: 3, QC: 4, DESIGNER: 5 };
    result.sort(function(a, b) {
      var ra = roleOrder[a.role] !== undefined ? roleOrder[a.role] : 99;
      var rb = roleOrder[b.role] !== undefined ? roleOrder[b.role] : 99;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

    return result;
  }

  // ============================================================
  // SECTION 5: getBankingDetails
  //
  // CEO-only: returns the full banking record for a staff member.
  // ============================================================

  /**
   * @param {string} actorEmail  CEO only
   * @param {string} personCode
   * @returns {Object|null}  Banking record or null if not found
   */
  function getBankingDetails(actorEmail, personCode) {
    var actor = RBAC.resolveActor(actorEmail);
    // Banking details require full financial access
    RBAC.enforcePermission(actor, RBAC.ACTIONS.PAYROLL_RUN);

    var rows;
    try {
      rows = DAL.readWhere(
        Config.TABLES.DIM_STAFF_BANKING,
        { person_code: personCode },
        { callerModule: MODULE }
      );
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return null;
      throw e;
    }

    if (!rows || rows.length === 0) return null;

    // Return most recent active record
    var active = rows.filter(function(r) { return String(r.active || '').toUpperCase() === 'TRUE'; });
    return active.length > 0 ? active[active.length - 1] : null;
  }

  // ============================================================
  // SECTION 6: bulkOnboardStaff
  //
  // Reads STG_STAFF_IMPORT and processes every row that has not
  // already been imported (import_status is blank or 'ERROR').
  // Writes import_status + import_notes back to each row.
  //
  // Returns: { total, created, skipped, errors, results[] }
  // ============================================================

  /**
   * Reads STG_STAFF_IMPORT and onboards each eligible row.
   * Idempotent — rows with import_status='IMPORTED' are skipped.
   * Auth: CEO + ADMIN (ADMIN_CONFIG).
   *
   * @param {string} actorEmail
   * Sends each newly created staff member the welcome email
   * (StaffOnboardingMailer.gs), capped at BULK_EMAIL_CAP_ per run to stay
   * well inside the daily Gmail quota. Past the cap, onboarding continues
   * without email; those person_codes are logged so the email can be sent
   * later. An email failure never fails the onboard.
   *
   * @returns {{ total: number, created: number, skipped: number, errors: number,
   *             emails_sent: number, emails_failed: number, emails_skipped_quota: number,
   *             results: Object[], partial: boolean }}
   */
  function bulkOnboardStaff(actorEmail) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    // ── Read the staging sheet ────────────────────────────────
    var importRows;
    try {
      importRows = DAL.readAll(Config.TABLES.STG_STAFF_IMPORT, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') {
        throw new Error('STG_STAFF_IMPORT sheet not found. Run SetupScript first to create it.');
      }
      throw e;
    }

    if (!importRows || importRows.length === 0) {
      return { total: 0, created: 0, skipped: 0, errors: 0, results: [], partial: false,
               emails_sent: 0, emails_failed: 0, emails_skipped_quota: 0 };
    }

    var summary = { total: 0, created: 0, skipped: 0, errors: 0, results: [], partial: false,
                    emails_sent: 0, emails_failed: 0, emails_skipped_quota: 0 };
    var emailAttempts      = 0;   // counts toward the cap whether or not the send succeeded
    var codesWithoutEmail  = [];

    for (var i = 0; i < importRows.length; i++) {
      if (i > 0 && i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
        Logger.warn('BULK_ONBOARD_QUOTA_CUTOFF', {
          module:    MODULE,
          message:   'Quota limit approaching — bulk import stopped early',
          processed: i,
          total:     importRows.length
        });
        summary.partial = true;
        break;
      }

      var row = importRows[i];

      // Skip blank rows (no person_code)
      var personCode = String(row.person_code || '').trim().toUpperCase();
      if (!personCode) continue;

      summary.total++;

      // Skip already-imported rows
      var existingStatus = String(row.import_status || '').trim().toUpperCase();
      if (existingStatus === 'IMPORTED') {
        summary.skipped++;
        summary.results.push({ person_code: personCode, status: 'SKIPPED', reason: 'Already imported' });
        continue;
      }

      // ── Process the row ──────────────────────────────────────
      var statusToWrite;
      var notesToWrite;

      try {
        var result = onboardStaffRow_(actor, actorEmail, row);
        statusToWrite = result.isNew ? 'IMPORTED' : 'SKIPPED_EXISTS';
        notesToWrite  = result.isNew ? 'Created successfully' : 'person_code already in DIM_STAFF_ROSTER';

        if (result.isNew) {
          summary.created++;

          // ── Best-effort welcome email, capped per run ──────────
          if (emailAttempts < BULK_EMAIL_CAP_) {
            emailAttempts++;
            try {
              if (sendNewStaffOnboardingEmail_(personCode) === true) summary.emails_sent++;
              else summary.emails_failed++;
            } catch (mailErr) {
              summary.emails_failed++;
              Logger.warn('BULK_ONBOARD_EMAIL_FAILED', {
                module: MODULE, person_code: personCode, error: mailErr.message
              });
            }
          } else {
            summary.emails_skipped_quota++;
            codesWithoutEmail.push(personCode);
          }
        } else {
          summary.skipped++;
        }

        summary.results.push({
          person_code: personCode,
          name:        String(row.name || ''),
          status:      statusToWrite,
          reason:      notesToWrite
        });

      } catch (rowErr) {
        statusToWrite = 'ERROR';
        notesToWrite  = rowErr.message || 'Unknown error';
        summary.errors++;

        summary.results.push({
          person_code: personCode,
          name:        String(row.name || ''),
          status:      'ERROR',
          reason:      notesToWrite
        });

        Logger.warn('BULK_ONBOARD_ROW_ERROR', {
          module:      MODULE,
          message:     'Error processing import row',
          person_code: personCode,
          error:       notesToWrite
        });
      }

      // ── Write status back to staging sheet ───────────────────
      try {
        DAL.updateWhere(
          Config.TABLES.STG_STAFF_IMPORT,
          { person_code: personCode },
          { import_status: statusToWrite, import_notes: notesToWrite },
          { callerModule: MODULE }
        );
      } catch (updateErr) {
        // Non-fatal — the onboarding itself succeeded; only the feedback write failed
        Logger.warn('BULK_ONBOARD_STATUS_WRITE_FAILED', {
          module:      MODULE,
          message:     'Could not write import_status back to STG_STAFF_IMPORT',
          person_code: personCode,
          error:       updateErr.message
        });
      }
    }

    if (codesWithoutEmail.length > 0) {
      Logger.warn('BULK_ONBOARD_EMAIL_QUOTA_GUARD', {
        module:  MODULE,
        message: 'Email quota guard: stopped sending welcome emails after ' + BULK_EMAIL_CAP_ +
                 ', remaining staff onboarded without email notification',
        person_codes_without_email: codesWithoutEmail
      });
    }

    Logger.info('BULK_ONBOARD_COMPLETE', {
      module:  MODULE,
      message: 'Bulk staff import complete',
      total:   summary.total,
      created: summary.created,
      skipped: summary.skipped,
      errors:  summary.errors,
      emails_sent:          summary.emails_sent,
      emails_failed:        summary.emails_failed,
      emails_skipped_quota: summary.emails_skipped_quota,
      actor:   actorEmail
    });

    return summary;
  }

  // ── Private helper: onboard a single row without auth re-check ─

  /**
   * Core onboarding logic extracted from onboardStaff() so that
   * bulkOnboardStaff() can auth once and call this per row.
   *
   * @param {Object} actor   Already-resolved RBAC actor
   * @param {string} actorEmail
   * @param {Object} payload  Row from STG_STAFF_IMPORT
   * @returns {{ personCode: string, isNew: boolean }}
   */
  function onboardStaffRow_(actor, actorEmail, payload) {
    // Validate required fields
    var required = ['person_code', 'name', 'email', 'role', 'pay_currency',
                    'pay_design', 'pay_qc', 'effective_from'];
    for (var i = 0; i < required.length; i++) {
      if (!payload[required[i]] && payload[required[i]] !== 0) {
        throw new Error('Missing required field: ' + required[i]);
      }
    }

    var personCode  = String(payload.person_code).trim().toUpperCase();
    var role        = String(payload.role).trim().toUpperCase();
    var payCurrency = String(payload.pay_currency).trim().toUpperCase();

    var validCurrencies = { INR: 1, CAD: 1, USD: 1 };

    if (!VALID_ONBOARD_ROLES_[role]) {
      throw new Error('Invalid role "' + role + '"');
    }
    if (!validCurrencies[payCurrency]) {
      throw new Error('Invalid pay_currency "' + payCurrency + '"');
    }

    // Check for existing roster row
    var existing;
    try {
      existing = DAL.readWhere(
        Config.TABLES.DIM_STAFF_ROSTER,
        { person_code: personCode },
        { callerModule: MODULE }
      );
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') existing = [];
      else throw e;
    }

    var isNew = !existing || existing.length === 0;

    if (isNew) {
      var rosterRow = {
        person_code:     personCode,
        name:            String(payload.name).trim(),
        email:           String(payload.email).trim().toLowerCase(),
        role:            role,
        supervisor_code: String(payload.supervisor_code || '').trim(),
        pm_code:         String(payload.pm_code         || '').trim(),
        pay_currency:    payCurrency,
        pay_design:      parseFloat(payload.pay_design) || 0,
        pay_qc:          parseFloat(payload.pay_qc)     || 0,
        bonus_eligible:  payload.bonus_eligible === true || String(payload.bonus_eligible || '').toUpperCase() === 'TRUE' ? 'TRUE' : 'FALSE',
        active:          'TRUE',
        effective_from:  String(payload.effective_from).trim(),
        effective_to:    String(payload.effective_to || '')
      };
      DAL.appendRow(Config.TABLES.DIM_STAFF_ROSTER, rosterRow, { callerModule: MODULE });
    }

    // Write banking if provided
    var hasBankingData = payload.account_number || payload.iban || payload.ifsc_code || payload.swift_bic;
    if (hasBankingData) {
      var existingBanking;
      try {
        existingBanking = DAL.readWhere(
          Config.TABLES.DIM_STAFF_BANKING,
          { person_code: personCode },
          { callerModule: MODULE }
        );
      } catch (e) {
        if (e.code === 'SHEET_NOT_FOUND') existingBanking = [];
        else throw e;
      }

      if (!existingBanking || existingBanking.length === 0) {
        var bankingRow = {
          person_code:         personCode,
          account_holder_name: String(payload.account_holder_name || payload.name || '').trim(),
          bank_name:           String(payload.bank_name           || '').trim(),
          bank_country:        String(payload.bank_country        || 'India').trim(),
          bank_branch:         String(payload.bank_branch         || '').trim(),
          bank_address:        String(payload.bank_address        || '').trim(),
          account_number:      String(payload.account_number      || '').trim(),
          account_type:        String(payload.account_type        || 'Savings').trim(),
          ifsc_code:           String(payload.ifsc_code           || '').trim().toUpperCase(),
          swift_bic:           String(payload.swift_bic           || '').trim().toUpperCase(),
          iban:                String(payload.iban                || '').trim().toUpperCase(),
          routing_number:      String(payload.routing_number      || '').trim(),
          institution_number:  String(payload.institution_number  || '').trim(),
          transit_number:      String(payload.transit_number      || '').trim(),
          currency:            payCurrency,
          purpose_of_payment:  String(payload.purpose_of_payment  || 'Contract services payment').trim(),
          ofx_recipient_id:    String(payload.ofx_recipient_id    || '').trim(),
          active:              'TRUE',
          created_at:          new Date().toISOString(),
          notes:               String(payload.banking_notes       || '').trim()
        };
        DAL.appendRow(Config.TABLES.DIM_STAFF_BANKING, bankingRow, { callerModule: MODULE });
      }
    }

    return { personCode: personCode, isNew: isNew };
  }

  // ============================================================
  // SECTION: EFFECTIVE-DATED SUPERVISOR CHANGE (Task 2)
  //
  // DIM_STAFF_ROSTER already has effective_from/effective_to columns
  // (per data-integrity.md Rule D4 — "all reference data has
  // effective_from/effective_to for point-in-time queries") but
  // onboardStaff() only ever writes one open-ended row per person_code
  // and never inserts a second historical row. changeSupervisor() is the
  // write path that actually uses the SCD-2 shape: closes the currently
  // open-ended row and inserts a new one, so a period-scoped lookup
  // (buildStaffCache_(asOfDate) in PayrollEngine.gs/QuarterlyBonusEngine.gs,
  // getMyRatees() in PortalData.gs) can resolve "who was this person's
  // supervisor as of date X" instead of only ever seeing the current
  // value. RBAC.buildTeamCodes() is deliberately NOT changed to be
  // date-aware — it answers "who can act on this today," which should
  // always reflect the current supervisor, not a historical one.
  //
  // Convention: the closed-out row's effective_to = the day BEFORE the
  // new effective date; the new row's effective_from = the change date
  // itself, effective_to = ''. Range lookups elsewhere are inclusive on
  // both ends against a single target date.
  // ============================================================

  /**
   * Normalizes a Sheets date cell (Date object or string) to 'YYYY-MM-DD'.
   * Mirrors PayrollEngine.gs's toIsoDate_ — separate module, can't share it.
   * Added 2026-07-27: the idempotency check below used to compare
   * effective_from with plain String() equality against a literal date
   * string, which only ever matched Jest's plain-string mock fixtures —
   * real Sheets returns a fresh Date object per read for a date-formatted
   * column, and String(dateObject) never equals 'YYYY-MM-DD'. Every
   * date-typed comparison in this function must go through this first.
   */
  function toIsoDateStr_(val) {
    if (!val) return '';
    if (val instanceof Date) {
      return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    return String(val).trim().substring(0, 10);
  }

  /** 'YYYY-MM-DD' -> 'YYYY-MM-DD' for the previous calendar day, UTC-based to avoid timezone drift. */
  function dayBefore_(isoDateStr) {
    var parts = String(isoDateStr).split('-');
    var d = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)));
    d.setUTCDate(d.getUTCDate() - 1);
    var mm = String(d.getUTCMonth() + 1); if (mm.length < 2) mm = '0' + mm;
    var dd = String(d.getUTCDate());      if (dd.length < 2) dd = '0' + dd;
    return d.getUTCFullYear() + '-' + mm + '-' + dd;
  }

  /**
   * True if setting personCode's supervisor to newSupervisorCode would
   * create a cycle in the reporting tree — i.e. newSupervisorCode already
   * (directly or transitively) reports up to personCode. Walks UP from
   * newSupervisorCode along each person's CURRENT (open-ended) row only;
   * the reporting tree must always be acyclic, independent of any
   * historical row shape.
   *
   * The QC network (Task 3, DIM_QC_ASSIGNMENTS) is intentionally cyclic
   * (e.g. BCH QCs SDA, SDA QCs BCH) — that is a wholly separate structure
   * and this check has nothing to do with it. This function only ever
   * reads supervisor_code.
   *
   * @param {string} personCode         already normalized (trimmed/upper)
   * @param {string} newSupervisorCode  already normalized (trimmed/upper)
   * @returns {boolean}
   */
  function wouldCreateCycle_(personCode, newSupervisorCode) {
    var current = newSupervisorCode;
    var visited = {};
    var maxDepth = 50; // defensive cap only — not expected to ever bind on real org depth

    for (var i = 0; i < maxDepth; i++) {
      if (current === personCode) return true;
      if (visited[current]) return false; // pre-existing cycle unrelated to this change — not this function's job to fix
      visited[current] = true;

      var rows;
      try {
        rows = DAL.readWhere(Config.TABLES.DIM_STAFF_ROSTER, { person_code: current }, { callerModule: MODULE });
      } catch (e) {
        return false;
      }
      var openRow = (rows || []).filter(function (r) { return !String(r.effective_to || '').trim(); })[0];
      var nextSupervisor = openRow ? String(openRow.supervisor_code || '').trim().toUpperCase() : '';
      if (!nextSupervisor) return false; // reached the top of the chain

      current = nextSupervisor;
    }
    return false;
  }

  /**
   * Generic SCD-2 field change for a DIM_STAFF_ROSTER row: closes the
   * currently open-ended row for personCode (effective_to = day before
   * effectiveDate) and inserts a new row with fieldChanges applied
   * (effective_from = effectiveDate, effective_to = ''). Every field NOT
   * named in fieldChanges is copied forward unchanged from the closed
   * row. Field-agnostic — callers decide WHAT changes (supervisor_code,
   * pay_design, role, ...); this only knows HOW to SCD-2 it. Any
   * field-specific validation (e.g. changeSupervisor's cycle check)
   * belongs in the caller, before this runs.
   *
   * Idempotent: if a row already exists with this exact effectiveDate as
   * its effective_from AND every fieldChanges key already holding its
   * target value, this is a no-op — no duplicate row is written.
   *
   * @param {string} personCode
   * @param {Object} fieldChanges   e.g. { supervisor_code: 'SDA' } or
   *                                { pay_design: 400, pay_qc: 400 }
   * @param {string} effectiveDate  'YYYY-MM-DD'
   * @returns {{ personCode: string, closedRow: boolean, newRowCreated: boolean }}
   */
  function scd2FieldChange_(personCode, fieldChanges, effectiveDate) {
    personCode    = String(personCode || '').trim().toUpperCase();
    effectiveDate = String(effectiveDate || '').trim();

    if (!personCode) {
      throw new Error('StaffOnboarding.scd2FieldChange_: personCode is required');
    }
    if (!effectiveDate) {
      throw new Error('StaffOnboarding.scd2FieldChange_: effectiveDate is required (YYYY-MM-DD)');
    }
    var changedFields = fieldChanges ? Object.keys(fieldChanges) : [];
    if (changedFields.length === 0) {
      throw new Error('StaffOnboarding.scd2FieldChange_: fieldChanges must have at least one field');
    }

    var existing;
    try {
      existing = DAL.readWhere(Config.TABLES.DIM_STAFF_ROSTER, { person_code: personCode }, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') existing = [];
      else throw e;
    }

    if (!existing || existing.length === 0) {
      throw new Error('StaffOnboarding.scd2FieldChange_: no DIM_STAFF_ROSTER row found for person_code "' + personCode + '"');
    }

    // Integrity pre-check: flag ANY row with an inverted validity window
    // (effective_to before effective_from) unconditionally, before anything
    // else runs — regardless of whether that row would otherwise match this
    // call's asOfDate/idempotency logic. This is real data corruption, not
    // a query-shape issue, and must surface loudly rather than sit silently
    // in a payroll table. Found 2026-07-27: a broken idempotency check (see
    // below) let repeat calls produce exactly this shape.
    existing.forEach(function (r) {
      var f = toIsoDateStr_(r.effective_from);
      var t = toIsoDateStr_(r.effective_to);
      if (f && t && t < f) {
        throw new Error('StaffOnboarding.scd2FieldChange_: person_code "' + personCode + '" has a ' +
                         'DIM_STAFF_ROSTER row with an inverted validity window (effective_from="' + f +
                         '" is AFTER effective_to="' + t + '") — this is data corruption, not a query issue. ' +
                         'Clean up the row before retrying.');
      }
    });

    // The row to close is whichever one is currently open-ended (effective_to blank).
    var openRows = existing.filter(function (r) { return !String(r.effective_to || '').trim(); });
    if (openRows.length === 0) {
      throw new Error('StaffOnboarding.scd2FieldChange_: no active (open-ended, current) DIM_STAFF_ROSTER row ' +
                       'found for person_code "' + personCode + '" — nothing to close');
    }
    if (openRows.length > 1) {
      throw new Error('StaffOnboarding.scd2FieldChange_: found ' + openRows.length + ' open-ended DIM_STAFF_ROSTER ' +
                       'rows for person_code "' + personCode + '" — refusing to guess which one to close ' +
                       '(supervisor_code values: ' + openRows.map(function (r) { return r.supervisor_code; }).join(', ') +
                       '). Clean up the duplicate rows before retrying.');
    }
    var currentRow = openRows[0];

    // True idempotency, checked against the CURRENT OPEN ROW specifically
    // (not "any existing row" — narrower and correct: a coincidentally
    // matching HISTORICAL closed row must never be treated as "already
    // done"). Normalizes effective_from via toIsoDateStr_ before comparing
    // — the old check compared String(r.effective_from) directly against
    // effectiveDate, which never matched a real Sheets Date object, so a
    // repeat call never hit this path and kept writing new rows instead.
    var currentRowEffectiveFrom = toIsoDateStr_(currentRow.effective_from);
    if (currentRowEffectiveFrom === effectiveDate) {
      var alreadyCurrent = changedFields.every(function (k) {
        return String(currentRow[k] == null ? '' : currentRow[k]).trim().toUpperCase() ===
               String(fieldChanges[k] == null ? '' : fieldChanges[k]).trim().toUpperCase();
      });
      if (alreadyCurrent) {
        Logger.info('SCD2_CHANGE_ALREADY_DONE', {
          module: MODULE, person_code: personCode,
          field_changes: fieldChanges, effective_date: effectiveDate
        });
        return {
          personCode: personCode, closedRow: false, newRowCreated: false,
          changed: false, reason: 'already_current'
        };
      }
    }

    var closedTo = dayBefore_(effectiveDate);

    // Invariant: closing the current row with this effectiveDate must never
    // produce effective_to < effective_from. The only way this can happen
    // via the public API is effectiveDate being at or before the current
    // row's own start date (a backdate earlier than when it began) — but
    // it's also the exact shape the idempotency bug produced when a repeat
    // call closed a row a PRIOR identical call had just opened. Reject it
    // outright rather than writing corrupted data.
    if (closedTo < currentRowEffectiveFrom) {
      throw new Error('StaffOnboarding.scd2FieldChange_: refusing to close person_code "' + personCode +
                       '"\'s current row (effective_from="' + currentRowEffectiveFrom + '") with effective_to="' +
                       closedTo + '" — that is BEFORE the row\'s own start date, an inverted/impossible validity ' +
                       'window. effectiveDate ("' + effectiveDate + '") must be after "' + currentRowEffectiveFrom + '".');
    }

    // Match on effective_to = '' rather than effective_from: effective_from
    // is a date-formatted DIM_STAFF_ROSTER column, and the real DAL's
    // matchesConditions_() uses loose `!=`, which is reference-identity for
    // two Date objects — Sheets returns a FRESH Date instance on every
    // getValues() read, so matching on a date-typed value captured earlier
    // (currentRow.effective_from) silently matched zero rows in production
    // (2026-07-25 SYR rehearsal). effective_to for the open row is a
    // genuinely blank cell, which Sheets reads back as a primitive '' on
    // every read regardless of formatting — safe to match on. openRows
    // above already confirmed exactly one such row exists for this person,
    // so the update below MUST affect exactly one row; anything else means
    // DIM_STAFF_ROSTER changed between reads and the write is aborted
    // rather than proceeding on a stale assumption either way.
    var updateResult = DAL.updateWhere(
      Config.TABLES.DIM_STAFF_ROSTER,
      { person_code: personCode, effective_to: '' },
      { effective_to: closedTo },
      { callerModule: MODULE }
    );
    var closedCount = (updateResult && typeof updateResult.updated === 'number') ? updateResult.updated : 0;
    if (closedCount !== 1) {
      throw new Error('StaffOnboarding.scd2FieldChange_: expected the close-row write to affect exactly 1 ' +
                       'row for person_code "' + personCode + '" but it reported ' + closedCount + '. ' +
                       'Aborting before appending the new row — DIM_STAFF_ROSTER is in an unexpected state ' +
                       'and needs investigation, not a retry.');
    }

    var newRow = Object.assign({}, currentRow, fieldChanges, {
      effective_from: effectiveDate,
      effective_to:   ''
    });
    // DAL.appendRow has no match-based silent-no-op mode like updateWhere —
    // it either completes (an unconditional sheet.appendRow(row) call) or
    // throws. Reaching the line after it without an exception means the
    // row was appended; there is no partial-success count to check here.
    DAL.appendRow(Config.TABLES.DIM_STAFF_ROSTER, newRow, { callerModule: MODULE });

    Logger.info('SCD2_FIELD_CHANGED', {
      module: MODULE, person_code: personCode, field_changes: fieldChanges,
      effective_date: effectiveDate, closed_effective_to: closedTo
    });

    return {
      personCode: personCode, closedRow: closedCount === 1, newRowCreated: true,
      changed: true, reason: 'applied'
    };
  }

  /**
   * Effective-dated supervisor change. Thin wrapper over
   * scd2FieldChange_() — adds the one piece of validation specific to
   * supervisor_code (the reporting tree must stay acyclic; other fields
   * like pay_design/role have no equivalent constraint) and delegates
   * the actual SCD-2 row mechanics to the shared helper.
   *
   * @param {string} actorEmail
   * @param {string} personCode
   * @param {string} newSupervisorCode
   * @param {string} effectiveDate  'YYYY-MM-DD'
   * @returns {{ personCode: string, closedRow: boolean, newRowCreated: boolean }}
   */
  function changeSupervisor(actorEmail, personCode, newSupervisorCode, effectiveDate) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    personCode        = String(personCode || '').trim().toUpperCase();
    newSupervisorCode = String(newSupervisorCode || '').trim().toUpperCase();

    if (wouldCreateCycle_(personCode, newSupervisorCode)) {
      throw new Error('StaffOnboarding.changeSupervisor: setting "' + personCode + '"\'s supervisor to "' +
                       newSupervisorCode + '" would create a cycle in the reporting tree (' +
                       newSupervisorCode + ' already reports up to ' + personCode + ', directly or transitively)');
    }

    return scd2FieldChange_(personCode, { supervisor_code: newSupervisorCode }, effectiveDate);
  }

  /**
   * Effective-dated pay rate change. Closes the current DIM_STAFF_ROSTER
   * row and inserts a new one, SCD-2 style — same mechanism as
   * changeSupervisor(). CEO + Admin only.
   *
   * If the person already has an open row whose own effective_from equals
   * effectiveDate (e.g. a row opened the same day by an unrelated field
   * change that carried the old rate forward), and the rates actually
   * differ, this throws — closing that row would produce an inverted
   * validity window. Fix that case with a direct field patch on the
   * existing row instead, not this function.
   *
   * @param {string} actorEmail
   * @param {string} personCode
   * @param {{ pay_design: number, pay_qc: number }} newRates  Both required —
   *   scd2FieldChange_ closes the old row before appending the new one, so a
   *   missing/invalid field here would close the old row successfully and
   *   then fail appending the new one, leaving the person with no open
   *   roster row at all. Validated up front specifically to avoid that.
   * @param {string} effectiveDate  'YYYY-MM-DD'
   * @returns {{ personCode: string, closedRow: boolean, newRowCreated: boolean }}
   */
  function changePayRate(actorEmail, personCode, newRates, effectiveDate) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    newRates = newRates || {};
    if (typeof newRates.pay_design !== 'number' || !isFinite(newRates.pay_design)) {
      throw new Error('StaffOnboarding.changePayRate: newRates.pay_design must be a finite number. Received: ' +
                       JSON.stringify(newRates.pay_design));
    }
    if (typeof newRates.pay_qc !== 'number' || !isFinite(newRates.pay_qc)) {
      throw new Error('StaffOnboarding.changePayRate: newRates.pay_qc must be a finite number. Received: ' +
                       JSON.stringify(newRates.pay_qc));
    }

    return scd2FieldChange_(personCode, {
      pay_design: newRates.pay_design,
      pay_qc:     newRates.pay_qc
    }, effectiveDate);
  }

  /**
   * Effective-dated role change. Closes the current DIM_STAFF_ROSTER row
   * and inserts a new one, SCD-2 style — same mechanism as
   * changeSupervisor()/changePayRate(). CEO + Admin only.
   *
   * Deliberately does NOT validate newRole against a canonical role
   * list: RBAC.gs's role matrix and DIM_STAFF_ROSTER's stored role
   * strings are not the same alphabet (RBAC aliases QC_REVIEWER -> QC
   * only inside its own permission-matrix lookup, never on the roster
   * value itself — see 2026-09-08 design spec, Discrepancy 1).
   * Cross-checking against RBAC's canonical set here risks rejecting a
   * legitimate roster role due to that exact aliasing mismatch. Callers
   * are responsible for passing a value DIM_STAFF_ROSTER already uses
   * elsewhere (DESIGNER, TEAM_LEAD, QC_REVIEWER, PM, CEO, ADMIN).
   *
   * @param {string} actorEmail
   * @param {string} personCode
   * @param {string} newRole
   * @param {string} effectiveDate  'YYYY-MM-DD'
   * @returns {{ personCode: string, closedRow: boolean, newRowCreated: boolean, changed: boolean, reason: string }}
   */
  function changeRole(actorEmail, personCode, newRole, effectiveDate) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    personCode = String(personCode || '').trim().toUpperCase();
    newRole    = String(newRole || '').trim().toUpperCase();

    if (!newRole) {
      throw new Error('StaffOnboarding.changeRole: newRole is required');
    }

    return scd2FieldChange_(personCode, { role: newRole }, effectiveDate);
  }

  /**
   * Effective-dated assignment of which Team Lead/PM supervises a
   * designer on a specific client account — the source of truth for
   * INR 25/hr supervisor bonus attribution (see 2026-09-08 design spec).
   * Same close-current/open-new SCD-2 pattern as scd2FieldChange_, but
   * keyed on (client_code, product_code, designer_code) — a fresh implementation, not
   * a reuse, since scd2FieldChange_ is keyed on person_code alone.
   * CEO + Admin only. Idempotent on (clientCode, productCode,
   * designerCode, supervisorCode, effectiveDate). productCode is optional —
   * blank means "covers every product on this account" (2026-09-10 design
   * spec §3/§4).
   *
   * @param {string} actorEmail
   * @param {string} clientCode
   * @param {string} designerCode
   * @param {string} supervisorCode
   * @param {string} effectiveDate  'YYYY-MM-DD'
   * @param {string} [productCode]  Optional; defaults to '' (covers all products)
   * @returns {{ clientCode: string, designerCode: string, productCode: string, closedRow: boolean, newRowCreated: boolean, changed: boolean, reason: string }}
   */
  function assignAccountSupervisor(actorEmail, clientCode, designerCode, supervisorCode, effectiveDate, productCode) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    clientCode     = String(clientCode || '').trim().toUpperCase();
    designerCode   = String(designerCode || '').trim().toUpperCase();
    supervisorCode = String(supervisorCode || '').trim().toUpperCase();
    effectiveDate  = String(effectiveDate || '').trim();
    productCode    = String(productCode || '').trim().toUpperCase();

    if (!clientCode)     throw new Error('StaffOnboarding.assignAccountSupervisor: clientCode is required');
    if (!designerCode)   throw new Error('StaffOnboarding.assignAccountSupervisor: designerCode is required');
    if (!supervisorCode) throw new Error('StaffOnboarding.assignAccountSupervisor: supervisorCode is required');
    if (!effectiveDate)  throw new Error('StaffOnboarding.assignAccountSupervisor: effectiveDate is required (YYYY-MM-DD)');

    if (productCode) {
      var anyExistingRow;
      try {
        anyExistingRow = DAL.readAll(Config.TABLES.REF_ACCOUNT_SUPERVISION, { callerModule: MODULE });
      } catch (e) {
        if (e.code === 'SHEET_NOT_FOUND') anyExistingRow = [];
        else throw e;
      }
      if (anyExistingRow.length > 0 && !anyExistingRow[0].hasOwnProperty('product_code')) {
        throw new Error('StaffOnboarding.assignAccountSupervisor: REF_ACCOUNT_SUPERVISION has no ' +
                         'product_code column yet — run runPatchAccountSupervisionSchema() first.');
      }
    }

    var existing;
    try {
      existing = DAL.readWhere(Config.TABLES.REF_ACCOUNT_SUPERVISION,
        { client_code: clientCode, designer_code: designerCode, product_code: productCode }, { callerModule: MODULE });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') existing = [];
      else throw e;
    }

    var openRows = (existing || []).filter(function (r) { return !String(r.effective_to || '').trim(); });
    if (openRows.length > 1) {
      throw new Error('StaffOnboarding.assignAccountSupervisor: found ' + openRows.length + ' open-ended rows for ' +
                       clientCode + '/' + productCode + '/' + designerCode + ' — refusing to guess which to close.');
    }

    var currentRow = openRows[0];

    if (currentRow) {
      var currentEffFrom = toIsoDateStr_(currentRow.effective_from);
      if (currentEffFrom === effectiveDate && String(currentRow.supervisor_code).trim().toUpperCase() === supervisorCode) {
        return { clientCode: clientCode, designerCode: designerCode, productCode: productCode, closedRow: false, newRowCreated: false,
                 changed: false, reason: 'already_current' };
      }
      var closedTo = dayBefore_(effectiveDate);
      if (closedTo < currentEffFrom) {
        throw new Error('StaffOnboarding.assignAccountSupervisor: refusing to close the current row for ' +
                         clientCode + '/' + productCode + '/' + designerCode + ' (effective_from="' + currentEffFrom + '") with ' +
                         'effective_to="' + closedTo + '" — that is BEFORE the row\'s own start date, an ' +
                         'inverted/impossible validity window. effectiveDate must be after "' + currentEffFrom + '".');
      }

      var updateResult = DAL.updateWhere(
        Config.TABLES.REF_ACCOUNT_SUPERVISION,
        { client_code: clientCode, designer_code: designerCode, product_code: productCode, effective_to: '' },
        { effective_to: closedTo },
        { callerModule: MODULE }
      );
      var closedCount = (updateResult && typeof updateResult.updated === 'number') ? updateResult.updated : 0;
      if (closedCount !== 1) {
        throw new Error('StaffOnboarding.assignAccountSupervisor: expected the close-row write to affect exactly ' +
                         '1 row for ' + clientCode + '/' + productCode + '/' + designerCode + ' but it reported ' + closedCount + '.');
      }
    }

    DAL.appendRow(Config.TABLES.REF_ACCOUNT_SUPERVISION, {
      client_code:     clientCode,
      product_code:    productCode,
      designer_code:   designerCode,
      supervisor_code: supervisorCode,
      effective_from:  effectiveDate,
      effective_to:    '',
      notes:           ''
    }, { callerModule: MODULE });

    return { clientCode: clientCode, designerCode: designerCode, productCode: productCode, closedRow: !!currentRow, newRowCreated: true,
             changed: true, reason: 'applied' };
  }

  // ============================================================
  // PUBLIC API
  // ============================================================
  // ============================================================
  // Offboarding — two steps (2026-12-09, PBG)
  //
  // endStaff:        sets effective_to = lastDay on the person's one open
  //                  row. active stays TRUE on purpose — PayrollEngine's
  //                  buildStaffCache_ drops active=FALSE rows before it
  //                  looks at dates, so deactivating before the last
  //                  month they worked has been paid would skip their pay.
  //                  Effective dating alone removes them from anything
  //                  resolved as of a later date (ratings lists, payroll
  //                  for later months, team views).
  // deactivateStaff: sets active=FALSE on all their rows (blocks portal
  //                  login — RBAC checks active, not effective_to). Run it
  //                  only after their final payroll. Requires endStaff first.
  // ============================================================

  /**
   * Ends a person's current DIM_STAFF_ROSTER row on lastDay. Refuses while
   * any active person still reports to them on an open row — reassign
   * those first with changeSupervisor(). CEO + Admin only. Idempotent.
   *
   * @param {string} actorEmail
   * @param {string} personCode
   * @param {string} lastDay  'YYYY-MM-DD' — last day they work (inclusive)
   * @returns {{ personCode: string, changed: boolean, reason: string }}
   */
  function endStaff(actorEmail, personCode, lastDay) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    personCode = String(personCode || '').trim().toUpperCase();
    lastDay    = String(lastDay || '').trim();
    if (!personCode) throw new Error('StaffOnboarding.endStaff: personCode is required');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(lastDay)) {
      throw new Error('StaffOnboarding.endStaff: lastDay must be YYYY-MM-DD, got "' + lastDay + '"');
    }

    var all  = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: MODULE }) || [];
    var mine = all.filter(function (r) { return String(r.person_code || '').trim().toUpperCase() === personCode; });
    if (mine.length === 0) throw new Error('StaffOnboarding.endStaff: no DIM_STAFF_ROSTER row for "' + personCode + '"');

    var open = mine.filter(function (r) { return !String(r.effective_to || '').trim(); });
    if (open.length === 0) {
      var ended = mine.some(function (r) { return toIsoDateStr_(r.effective_to) === lastDay; });
      if (ended) return { personCode: personCode, changed: false, reason: 'already_ended' };
      throw new Error('StaffOnboarding.endStaff: "' + personCode + '" has no open row to end, and none ends on ' + lastDay);
    }
    if (open.length > 1) {
      throw new Error('StaffOnboarding.endStaff: "' + personCode + '" has ' + open.length +
                      ' open rows — clean up the duplicates first');
    }
    var from = toIsoDateStr_(open[0].effective_from);
    if (from && lastDay < from) {
      throw new Error('StaffOnboarding.endStaff: lastDay ' + lastDay + ' is before the open row\'s effective_from ' +
                      from + ' — that would be an inverted validity window');
    }

    var reports = all.filter(function (r) {
      return String(r.supervisor_code || '').trim().toUpperCase() === personCode &&
             !String(r.effective_to || '').trim() &&
             String(r.active || '').toUpperCase().trim() === 'TRUE';
    }).map(function (r) { return String(r.person_code || '').trim(); });
    if (reports.length > 0) {
      throw new Error('StaffOnboarding.endStaff: ' + reports.join(', ') + ' still report to ' + personCode +
                      ' — reassign them with changeSupervisor() first');
    }

    var res = DAL.updateWhere(Config.TABLES.DIM_STAFF_ROSTER,
      { person_code: open[0].person_code, effective_to: '' },
      { effective_to: lastDay },
      { callerModule: MODULE });
    if (!res || res.updated !== 1) {
      throw new Error('StaffOnboarding.endStaff: expected to end exactly 1 row for "' + personCode +
                      '", updated ' + (res ? res.updated : 0));
    }
    Logger.info('STAFF_ENDED', { module: MODULE, person_code: personCode, last_day: lastDay,
                                 actor: actor.personCode });
    return { personCode: personCode, changed: true, reason: 'ended' };
  }

  /**
   * Sets active=FALSE on every DIM_STAFF_ROSTER row of a person whose rows
   * are all already ended (endStaff first). Blocks portal login. Run only
   * after their final payroll. CEO + Admin only. Idempotent.
   *
   * @param {string} actorEmail
   * @param {string} personCode
   * @returns {{ personCode: string, changed: boolean, rows: number }}
   */
  function deactivateStaff(actorEmail, personCode) {
    var actor = RBAC.resolveActor(actorEmail);
    RBAC.enforcePermission(actor, RBAC.ACTIONS.ADMIN_CONFIG);

    personCode = String(personCode || '').trim().toUpperCase();
    var mine = (DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: MODULE }) || [])
      .filter(function (r) { return String(r.person_code || '').trim().toUpperCase() === personCode; });
    if (mine.length === 0) throw new Error('StaffOnboarding.deactivateStaff: no DIM_STAFF_ROSTER row for "' + personCode + '"');
    if (mine.some(function (r) { return !String(r.effective_to || '').trim(); })) {
      throw new Error('StaffOnboarding.deactivateStaff: "' + personCode + '" still has an open row — run endStaff() first');
    }
    var activeRows = mine.filter(function (r) { return String(r.active || '').toUpperCase().trim() === 'TRUE' || r.active === true; });
    if (activeRows.length === 0) return { personCode: personCode, changed: false, rows: 0 };

    var res = DAL.updateWhere(Config.TABLES.DIM_STAFF_ROSTER,
      { person_code: mine[0].person_code },
      { active: 'FALSE' },
      { callerModule: MODULE });
    Logger.info('STAFF_DEACTIVATED', { module: MODULE, person_code: personCode,
                                       rows: res ? res.updated : 0, actor: actor.personCode });
    return { personCode: personCode, changed: true, rows: res ? res.updated : 0 };
  }

  return {
    /**
     * Onboard a new staff member. Writes DIM_STAFF_ROSTER + DIM_STAFF_BANKING.
     * CEO + Admin only. Idempotent on person_code.
     */
    onboardStaff: onboardStaff,

    /**
     * Generate a Google Doc contractor agreement for a staff member.
     * Creates the document in Google Drive (BLC Contractor Agreements folder).
     * CEO + Admin only.
     */
    generateContract: generateContract,

    /**
     * Returns all active staff with contract + banking status flags.
     * Does NOT expose sensitive banking details.
     * CEO + Admin only.
     */
    getStaffList: getStaffList,

    /**
     * Returns full banking details for a staff member.
     * CEO only (PAYROLL_RUN permission required).
     */
    getBankingDetails: getBankingDetails,

    /**
     * Reads STG_STAFF_IMPORT and onboards each unprocessed row.
     * Writes import_status + import_notes back per row.
     * CEO + Admin only. Safe to re-run — already-IMPORTED rows are skipped.
     * Returns { total, created, skipped, errors, results[] }.
     */
    bulkOnboardStaff: bulkOnboardStaff,

    /**
     * Effective-dated supervisor change (Task 2). Closes the current
     * DIM_STAFF_ROSTER row and inserts a new one, SCD-2 style — see the
     * section comment above for the full convention. CEO + Admin only.
     * Idempotent on (person_code, newSupervisorCode, effectiveDate).
     */
    changeSupervisor: changeSupervisor,

    /**
     * Effective-dated pay rate change (pay_design/pay_qc). Closes the
     * current DIM_STAFF_ROSTER row and inserts a new one, SCD-2 style —
     * see changeSupervisor's section comment for the full convention.
     * CEO + Admin only. Idempotent on (person_code, rates, effectiveDate).
     */
    changePayRate: changePayRate,

    /**
     * Effective-dated role change (DIM_STAFF_ROSTER.role). Closes the
     * current row and inserts a new one, SCD-2 style — see
     * changeSupervisor's section comment for the full convention.
     * CEO + Admin only. Idempotent on (person_code, newRole, effectiveDate).
     */
    changeRole: changeRole,

    /**
     * Effective-dated assignment of a designer's supervisor on a specific
     * client account (REF_ACCOUNT_SUPERVISION). CEO + Admin only.
     * Idempotent on (clientCode, productCode, designerCode, supervisorCode, effectiveDate).
     */
    assignAccountSupervisor: assignAccountSupervisor,

    /** Offboarding step 1: end the person's open row on lastDay (active stays TRUE). */
    endStaff: endStaff,

    /** Offboarding step 2, after final payroll: active=FALSE on all rows (blocks login). */
    deactivateStaff: deactivateStaff
  };

}());

/**
 * ONE-TIME: Patches REF_ACCOUNT_SUPERVISION's header row to add a
 * 'product_code' column, needed for the 2026-09-10 product-scoped-
 * supervision design (Phase 1.5).
 *
 * Run this ONCE from the Apps Script editor, in DEV first then PROD,
 * before calling assignAccountSupervisor() with a productCode, or
 * before the 15-row backfill (design spec §9). Safe to re-run — skips
 * if the column already exists.
 */
function runPatchAccountSupervisionSchema() {
  var ss    = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(Config.TABLES.REF_ACCOUNT_SUPERVISION);
  if (!sheet) {
    console.log('REF_ACCOUNT_SUPERVISION sheet not found — nothing to patch.');
    return;
  }

  var lastCol = sheet.getLastColumn();
  if (lastCol === 0) {
    var newHeader = ['client_code', 'product_code', 'designer_code', 'supervisor_code',
                      'effective_from', 'effective_to', 'notes'];
    sheet.getRange(1, 1, 1, newHeader.length).setValues([newHeader]);
    console.log('SET header on empty sheet: REF_ACCOUNT_SUPERVISION');
    return;
  }

  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  if (headers.indexOf('product_code') >= 0) {
    console.log('SKIP REF_ACCOUNT_SUPERVISION — already has product_code');
    return;
  }

  sheet.insertColumnAfter(lastCol);
  sheet.getRange(1, lastCol + 1).setValue('product_code');
  console.log('PATCHED REF_ACCOUNT_SUPERVISION — added product_code column');
}
