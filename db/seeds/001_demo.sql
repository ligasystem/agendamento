-- =====================================================================
-- LigaSystem — seed de DEMONSTRAÇÃO (não usar em produção)
-- Tenant A: Hospital Oncológico Esperança (cadastro completo)
-- Tenant B: Clínica Onco Vida (mínimo, para provar isolamento multi-tenant)
-- Códigos TUSS e nomes são ilustrativos.
-- =====================================================================
\set A '''10000000-0000-4000-8000-000000000001'''
\set B '''10000000-0000-4000-8000-000000000002'''

INSERT INTO tenants (id, slug, name, cnpj, timezone) VALUES
 (:A, 'esperanca', 'Hospital Oncológico Esperança', '11222333000181', 'America/Sao_Paulo'),
 (:B, 'oncovida',  'Clínica Onco Vida',             '44555666000199', 'America/Sao_Paulo');

-- API Keys (formato ls_<prefixo>_<segredo>; armazenado só o SHA-256)
INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, role)
SELECT t, n, p, encode(sha256(convert_to('ls_' || p || '_' || s, 'UTF8')), 'hex'), r::api_role FROM (VALUES
 (:A::uuid, 'Agente IA WhatsApp', 'botesp01', 'demoBotEsperanca2026',  'api_bot_whatsapp'),
 (:A::uuid, 'Recepção Central',   'recesp01', 'demoRecepcao2026',      'recepcao'),
 (:A::uuid, 'Farmácia Clínica',   'faresp01', 'demoFarmacia2026',      'farmacia'),
 (:A::uuid, 'Faturamento',        'fatesp01', 'demoFaturamento2026',   'faturamento'),
 (:A::uuid, 'Administrador',      'admesp01', 'demoAdmin2026',         'admin'),
 (:B::uuid, 'Agente IA WhatsApp', 'botvid01', 'demoBotVida2026',       'api_bot_whatsapp'),
 (:B::uuid, 'Recepção',           'recvid01', 'demoRecepcaoVida2026',  'recepcao')
) v(t, n, p, s, r);

-- ---------------------------------------------------------------- especialidades
INSERT INTO specialties (id, tenant_id, code, name) VALUES
 ('20000000-0000-4000-8000-000000000001', :A, 'ONC_CLIN', 'Oncologia Clínica'),
 ('20000000-0000-4000-8000-000000000002', :A, 'HEMATO',   'Hematologia'),
 ('20000000-0000-4000-8000-000000000003', :A, 'MASTO',    'Mastologia'),
 ('20000000-0000-4000-8000-000000000004', :A, 'CIR_ONC',  'Cirurgia Oncológica'),
 ('20000000-0000-4000-8000-000000000005', :A, 'RADIO',    'Radiologia e Medicina Nuclear'),
 ('20000000-0000-4000-8000-000000000006', :A, 'MULTI',    'Equipe Multiprofissional'),
 ('20000000-0000-4000-8000-000000000007', :A, 'RADIOTER', 'Radioterapia'),
 ('20000000-0000-4000-8000-000000000101', :B, 'ONC_CLIN', 'Oncologia Clínica');

-- ---------------------------------------------------------------- profissionais
INSERT INTO professionals (id, tenant_id, name, kind, council, specialty_id) VALUES
 ('30000000-0000-4000-8000-000000000001', :A, 'Dra. Ana Souza',      'medico',       'CRM-SP 100001', '20000000-0000-4000-8000-000000000001'),
 ('30000000-0000-4000-8000-000000000002', :A, 'Dr. Bruno Lima',      'medico',       'CRM-SP 100002', '20000000-0000-4000-8000-000000000002'),
 ('30000000-0000-4000-8000-000000000003', :A, 'Dra. Carla Mendes',   'medico',       'CRM-SP 100003', '20000000-0000-4000-8000-000000000003'),
 ('30000000-0000-4000-8000-000000000004', :A, 'Dr. Diego Rocha',     'medico',       'CRM-SP 100004', '20000000-0000-4000-8000-000000000004'),
 ('30000000-0000-4000-8000-000000000005', :A, 'Dr. Eduardo Prado',   'anestesista',  'CRM-SP 100005', NULL),
 ('30000000-0000-4000-8000-000000000006', :A, 'Enf. Fernanda Reis',  'enfermeiro',   'COREN-SP 2001', '20000000-0000-4000-8000-000000000006'),
 ('30000000-0000-4000-8000-000000000007', :A, 'Farm. Gustavo Nunes', 'farmaceutico', 'CRF-SP 3001',   '20000000-0000-4000-8000-000000000006'),
 ('30000000-0000-4000-8000-000000000008', :A, 'Nutri. Helena Dias',  'nutricionista','CRN-3 4001',    '20000000-0000-4000-8000-000000000006'),
 ('30000000-0000-4000-8000-000000000009', :A, 'Dra. Júlia Torres',   'medico',       'CRM-SP 100009', '20000000-0000-4000-8000-000000000007'),
 ('30000000-0000-4000-8000-000000000010', :A, 'Psic. Laura Campos',  'psicologo',    'CRP-06 5001',   '20000000-0000-4000-8000-000000000006'),
 ('30000000-0000-4000-8000-000000000101', :B, 'Dr. Igor Martins',    'medico',       'CRM-RJ 500001', '20000000-0000-4000-8000-000000000101');

-- ---------------------------------------------------------------- salas, equipamentos, poltronas, leitos
INSERT INTO rooms (id, tenant_id, name, kind, floor) VALUES
 ('40000000-0000-4000-8000-000000000001', :A, 'Consultório 1',          'consultorio',    '2º'),
 ('40000000-0000-4000-8000-000000000002', :A, 'Consultório 2',          'consultorio',    '2º'),
 ('40000000-0000-4000-8000-000000000003', :A, 'Consultório 3',          'consultorio',    '2º'),
 ('40000000-0000-4000-8000-000000000004', :A, 'Consultório 4 (multiprofissional)', 'consultorio', '2º'),
 ('40000000-0000-4000-8000-000000000010', :A, 'Sala PET-CT',            'sala_exame',     'Térreo'),
 ('40000000-0000-4000-8000-000000000011', :A, 'Sala Tomografia',        'sala_exame',     'Térreo'),
 ('40000000-0000-4000-8000-000000000012', :A, 'Sala Ressonância',       'sala_exame',     'Térreo'),
 ('40000000-0000-4000-8000-000000000013', :A, 'Sala Ultrassonografia',  'sala_exame',     'Térreo'),
 ('40000000-0000-4000-8000-000000000014', :A, 'Sala Mamografia',        'sala_exame',     'Térreo'),
 ('40000000-0000-4000-8000-000000000015', :A, 'Coleta Laboratório',     'laboratorio',    'Térreo'),
 ('40000000-0000-4000-8000-000000000016', :A, 'Bunker Radioterapia',    'sala_exame',     'Subsolo'),
 ('40000000-0000-4000-8000-000000000020', :A, 'Sala Cirúrgica 1',       'sala_cirurgica', '4º'),
 ('40000000-0000-4000-8000-000000000021', :A, 'RPA',                    'rpa',            '4º'),
 ('40000000-0000-4000-8000-000000000030', :A, 'Central de Infusão',     'infusao',        '3º'),
 ('40000000-0000-4000-8000-000000000101', :B, 'Consultório A',          'consultorio',    '1º');

INSERT INTO equipments (id, tenant_id, room_id, name, modality) VALUES
 ('41000000-0000-4000-8000-000000000001', :A, '40000000-0000-4000-8000-000000000010', 'PET-CT Discovery MI',   'pet_ct'),
 ('41000000-0000-4000-8000-000000000002', :A, '40000000-0000-4000-8000-000000000011', 'Tomógrafo 128 canais',  'tomografia'),
 ('41000000-0000-4000-8000-000000000003', :A, '40000000-0000-4000-8000-000000000012', 'Ressonância 1.5T',      'ressonancia'),
 ('41000000-0000-4000-8000-000000000004', :A, '40000000-0000-4000-8000-000000000013', 'Ultrassom Logiq E10',   'ultrassom'),
 ('41000000-0000-4000-8000-000000000005', :A, '40000000-0000-4000-8000-000000000014', 'Mamógrafo digital 3D',  'mamografia'),
 ('41000000-0000-4000-8000-000000000006', :A, '40000000-0000-4000-8000-000000000015', 'Box de coleta',         'laboratorio'),
 ('41000000-0000-4000-8000-000000000007', :A, '40000000-0000-4000-8000-000000000016', 'Acelerador linear',     'radioterapia');

INSERT INTO chairs (id, tenant_id, room_id, code, kind)
SELECT ('42000000-0000-4000-8000-0000000000' || lpad(g::text, 2, '0'))::uuid, :A,
       '40000000-0000-4000-8000-000000000030',
       CASE WHEN g <= 6 THEN 'P0' || g ELSE 'L0' || (g - 6) END,
       CASE WHEN g <= 6 THEN 'poltrona' ELSE 'leito' END
FROM generate_series(1, 8) g;

INSERT INTO beds (id, tenant_id, code, kind, unit) VALUES
 ('43000000-0000-4000-8000-000000000001', :A, 'ENF-401', 'enfermaria', 'Internação Cirúrgica'),
 ('43000000-0000-4000-8000-000000000002', :A, 'ENF-402', 'enfermaria', 'Internação Cirúrgica'),
 ('43000000-0000-4000-8000-000000000003', :A, 'UTI-01',  'uti',        'UTI Adulto'),
 ('43000000-0000-4000-8000-000000000004', :A, 'UTI-02',  'uti',        'UTI Adulto');

-- ---------------------------------------------------------------- convênios
INSERT INTO insurers (id, tenant_id, name, ans_code, kind) VALUES
 ('50000000-0000-4000-8000-000000000001', :A, 'Particular',      NULL,     'particular'),
 ('50000000-0000-4000-8000-000000000002', :A, 'Unimed',          '343889', 'convenio'),
 ('50000000-0000-4000-8000-000000000003', :A, 'Bradesco Saúde',  '005711', 'convenio'),
 ('50000000-0000-4000-8000-000000000101', :B, 'Particular',      NULL,     'particular');

INSERT INTO insurance_plans (id, tenant_id, insurer_id, name) VALUES
 ('51000000-0000-4000-8000-000000000001', :A, '50000000-0000-4000-8000-000000000002', 'Unimed Nacional'),
 ('51000000-0000-4000-8000-000000000002', :A, '50000000-0000-4000-8000-000000000002', 'Unimed Básico Regional'),
 ('51000000-0000-4000-8000-000000000003', :A, '50000000-0000-4000-8000-000000000003', 'Bradesco Top Nacional');

-- ---------------------------------------------------------------- preparos
INSERT INTO preparos (id, tenant_id, code, title, fasting_hours, suspend_medications, requires_contrast, requires_companion, instructions, whatsapp_text) VALUES
 ('60000000-0000-4000-8000-000000000001', :A, 'PREP_PETCT', 'Preparo PET-CT (FDG-18F)', 6,
  'Diabéticos: não usar insulina rápida nas 4h anteriores; metformina conforme orientação médica', false, true,
  'Jejum absoluto de 6 horas (água liberada). Dieta pobre em carboidratos nas 24h anteriores. Evitar atividade física intensa por 24h. Glicemia capilar será medida na chegada (deve estar < 200 mg/dL). Chegar 30 minutos antes. Trazer exames anteriores. Duração total aproximada de 2h30.',
  '🩺 *Preparo PET-CT*\n• Jejum de *6h* (água liberada)\n• 24h antes: evite massas, doces e pães; *sem atividade física*\n• Diabético? Fale com a equipe sobre insulina/metformina\n• Chegue *30 min antes* e traga exames anteriores\n• Duração ~2h30. Venha com acompanhante.'),
 ('60000000-0000-4000-8000-000000000002', :A, 'PREP_TC_CONTRASTE', 'Tomografia com contraste iodado', 4,
  'Metformina: suspender no dia do exame e por 48h após', true, false,
  'Jejum de 4 horas. Trazer creatinina recente (até 30 dias) se maior de 60 anos, diabético, hipertenso ou nefropata. Informar alergia a contraste/iodo. Hidratar-se bem após o exame.',
  '🩻 *Preparo Tomografia com contraste*\n• Jejum de *4h*\n• Traga *creatinina* recente (até 30 dias)\n• Usa *metformina*? Suspenda no dia e por 48h após\n• Avise se tiver *alergia a iodo/contraste*'),
 ('60000000-0000-4000-8000-000000000003', :A, 'PREP_RM', 'Ressonância com gadolínio', 4, NULL, true, false,
  'Jejum de 4 horas. Retirar objetos metálicos. Informar marca-passo, clipes, implantes ou claustrofobia. Trazer creatinina recente.',
  '🧲 *Preparo Ressonância*\n• Jejum de *4h*\n• Avise se tiver *marca-passo*, implantes metálicos ou claustrofobia\n• Traga *creatinina* recente'),
 ('60000000-0000-4000-8000-000000000004', :A, 'PREP_US_ABD', 'Ultrassonografia de abdome', 8, NULL, false, false,
  'Jejum de 8 horas. Na véspera, dieta leve e sem gordura. Tomar 4 copos de água 1h antes, sem urinar.',
  '🔊 *Preparo Ultrassom de abdome*\n• Jejum de *8h*\n• 1h antes: beba *4 copos de água* e não urine'),
 ('60000000-0000-4000-8000-000000000005', :A, 'PREP_MAMO', 'Mamografia', NULL, NULL, false, false,
  'Não usar desodorante, talco ou cremes nas mamas e axilas no dia. Trazer mamografias anteriores.',
  '🎀 *Preparo Mamografia*\n• *Não use desodorante*, talco ou creme nas axilas/mamas\n• Traga mamografias anteriores'),
 ('60000000-0000-4000-8000-000000000006', :A, 'PREP_LAB', 'Exames laboratoriais pré-quimioterapia', 8, NULL, false, false,
  'Jejum de 8 horas (água liberada). Coleta deve ocorrer até 48h antes da quimioterapia.',
  '🧪 *Preparo Coleta de Sangue*\n• Jejum de *8h* (água liberada)\n• Traga o pedido médico'),
 ('60000000-0000-4000-8000-000000000007', :A, 'PREP_QT', 'Sessão de quimioterapia/imunoterapia', NULL, NULL, false, true,
  'Alimentar-se levemente antes. Tomar medicações pré-quimio prescritas. Trazer exames laboratoriais recentes. Usar roupas confortáveis. A sessão pode durar várias horas.',
  '💉 *Orientações para sua sessão de infusão*\n• Faça uma *refeição leve* antes\n• Tome as pré-medicações prescritas\n• Traga seus *exames de sangue* recentes\n• Roupa confortável e *acompanhante*'),
 ('60000000-0000-4000-8000-000000000008', :A, 'PREP_CIR', 'Pré-operatório', 8,
  'Anticoagulantes/AAS: suspender conforme orientação do cirurgião (geralmente 5–7 dias)', false, true,
  'Jejum de 8 horas. Internação 2 horas antes. Trazer exames pré-operatórios, risco cirúrgico e termo de consentimento assinado.',
  '🏥 *Pré-operatório*\n• Jejum de *8h*\n• Chegue *2h antes* para internação\n• Traga exames pré-op e risco cirúrgico'),
 ('60000000-0000-4000-8000-000000000009', :A, 'PREP_BIOPSIA', 'Biópsia guiada por imagem', 4,
  'Suspender AAS/anticoagulantes conforme orientação médica (5–7 dias)', false, true,
  'Jejum de 4 horas. Informar uso de anticoagulantes. Vir com acompanhante.',
  '🔬 *Preparo Biópsia*\n• Jejum de *4h*\n• Usa *AAS ou anticoagulante*? Avise a equipe\n• Venha com acompanhante');

-- ---------------------------------------------------------------- estoque
INSERT INTO inventory_items (id, tenant_id, code, name, category, unit, quantity_on_hand, min_stock, lot, expires_at) VALUES
 ('80000000-0000-4000-8000-000000000001', :A, 'RF-FDG18F',   'FDG-18F (cota de doses contratada)', 'radiofarmaco', 'dose', 4, 2, 'COTA-CICLOTRON', NULL),  -- produção diária: saldo = cota contratada
 ('80000000-0000-4000-8000-000000000002', :A, 'CTR-IOD100',  'Contraste iodado 100 mL',        'contraste',     'fr',   50,  10, 'IOD-2611', (date_trunc('month', current_date) + interval '12 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000003', :A, 'CTR-GADO15',  'Gadolínio 15 mL',                'contraste',     'fr',   20,  5, 'GAD-2609',  (date_trunc('month', current_date) + interval '10 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000004', :A, 'KIT-AVP',     'Kit acesso venoso periférico',   'kit',           'un',   200, 30, 'AVP-01',   (date_trunc('month', current_date) + interval '14 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000005', :A, 'KIT-QT',      'Kit infusão quimioterapia (equipo fotossensível)', 'kit', 'un', 40, 10, 'KQT-07', (date_trunc('month', current_date) + interval '13 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000006', :A, 'QT-OXALI100', 'Oxaliplatina 100 mg',            'quimioterapico','fa',   10, 4, 'OXA-55',    (date_trunc('month', current_date) + interval '7 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000007', :A, 'QT-LEUCO50',  'Leucovorina cálcica 50 mg',      'quimioterapico','fa',   10, 4, 'LEU-12',    (date_trunc('month', current_date) + interval '7 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000008', :A, 'QT-5FU500',   'Fluorouracil 500 mg',            'quimioterapico','fa',   10, 4, '5FU-33',    (date_trunc('month', current_date) + interval '7 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000009', :A, 'QT-DOXO50',   'Doxorrubicina 50 mg',            'quimioterapico','fa',   8,  3, 'DOX-21',    (date_trunc('month', current_date) + interval '6 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000010', :A, 'QT-CICLO1G',  'Ciclofosfamida 1 g',             'quimioterapico','fa',   8,  3, 'CIC-08',    (date_trunc('month', current_date) + interval '6 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000011', :A, 'QT-PACLI300', 'Paclitaxel 300 mg',              'quimioterapico','fa',   12, 4, 'PAC-19',    (date_trunc('month', current_date) + interval '9 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000012', :A, 'QT-RITUX500', 'Rituximabe 500 mg',              'quimioterapico','fa',   2,  2, 'RIT-03',    (date_trunc('month', current_date) + interval '4 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000013', :A, 'IMU-PEMBRO100','Pembrolizumabe 100 mg',         'quimioterapico','fa',   3,  2, 'PEM-44',    (date_trunc('month', current_date) + interval '5 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000014', :A, 'KIT-BIOPSIA', 'Kit biópsia core 14G',           'kit',           'un',   5,  2, 'BIO-02',    (date_trunc('month', current_date) + interval '15 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000015', :A, 'OPME-EXPMAM', 'Expansor mamário (OPME)',        'opme',          'un',   1,  1, 'EXP-77',    (date_trunc('month', current_date) + interval '37 months')::date),
 ('80000000-0000-4000-8000-000000000016', :A, 'OPME-GRAMP',  'Grampeador linear cortante (OPME)','opme',         'un',   2,  1, 'GRA-15',    (date_trunc('month', current_date) + interval '31 months' - interval '1 day')::date),
 ('80000000-0000-4000-8000-000000000017', :A, 'KIT-CIRMAMA', 'Kit cirúrgico mastectomia',      'kit',           'un',   5,  2, 'KCM-09',    (date_trunc('month', current_date) + interval '19 months' - interval '1 day')::date);

-- ---------------------------------------------------------------- procedimentos
INSERT INTO procedures (id, tenant_id, code, name, appointment_type, default_subtype, exam_modality, specialty_id, duration_minutes, turnover_minutes, room_kind, preparo_id, bot_bookable, requires_pharma_validation, rpa_minutes, postop_bed_kind, postop_days, price_particular) VALUES
 ('70000000-0000-4000-8000-000000000001', :A, '10101012-ONC1', 'Primeira consulta - Oncologia Clínica', 'consulta', 'primeira_consulta', NULL, '20000000-0000-4000-8000-000000000001', 40, 0, 'consultorio', NULL, true, false, 0, NULL, 0, 650),
 ('70000000-0000-4000-8000-000000000002', :A, '10101012-ONCR', 'Retorno - Oncologia Clínica',          'consulta', 'retorno', NULL, '20000000-0000-4000-8000-000000000001', 20, 0, 'consultorio', NULL, true, false, 0, NULL, 0, 0),
 ('70000000-0000-4000-8000-000000000003', :A, '10101012-HEM1', 'Primeira consulta - Hematologia',      'consulta', 'primeira_consulta', NULL, '20000000-0000-4000-8000-000000000002', 40, 0, 'consultorio', NULL, true, false, 0, NULL, 0, 650),
 ('70000000-0000-4000-8000-000000000004', :A, '10101012-MAS1', 'Consulta - Mastologia',                'consulta', 'primeira_consulta', NULL, '20000000-0000-4000-8000-000000000003', 30, 0, 'consultorio', NULL, true, false, 0, NULL, 0, 500),
 ('70000000-0000-4000-8000-000000000005', :A, '10102019-PAR',  'Parecer oncológico (interconsulta)',   'consulta', 'parecer', NULL, '20000000-0000-4000-8000-000000000001', 30, 0, 'consultorio', NULL, false, false, 0, NULL, 0, 400),
 ('70000000-0000-4000-8000-000000000006', :A, '50000187-NUT',  'Consulta - Nutrição oncológica',       'consulta', 'primeira_consulta', NULL, '20000000-0000-4000-8000-000000000006', 30, 0, 'consultorio', NULL, false, false, 0, NULL, 0, 180),
 ('70000000-0000-4000-8000-000000000007', :A, '50000144-PSI',  'Consulta - Psico-oncologia',           'consulta', 'primeira_consulta', NULL, '20000000-0000-4000-8000-000000000006', 30, 0, 'consultorio', NULL, false, false, 0, NULL, 0, 200),
 ('70000000-0000-4000-8000-000000000010', :A, '41001060-PET',  'PET-CT oncológico corpo inteiro (FDG)','exame', 'exame', 'pet_ct',      '20000000-0000-4000-8000-000000000005', 90, 15, 'sala_exame', '60000000-0000-4000-8000-000000000001', true, false, 0, NULL, 0, 4800),
 ('70000000-0000-4000-8000-000000000011', :A, '41001095-TC',   'TC tórax e abdome com contraste',      'exame', 'exame', 'tomografia',  '20000000-0000-4000-8000-000000000005', 30, 0,  'sala_exame', '60000000-0000-4000-8000-000000000002', true, false, 0, NULL, 0, 1200),
 ('70000000-0000-4000-8000-000000000012', :A, '41101227-RM',   'RM de mamas com gadolínio',            'exame', 'exame', 'ressonancia', '20000000-0000-4000-8000-000000000005', 45, 0,  'sala_exame', '60000000-0000-4000-8000-000000000003', true, false, 0, NULL, 0, 1600),
 ('70000000-0000-4000-8000-000000000013', :A, '40901122-US',   'Ultrassonografia de abdome total',     'exame', 'exame', 'ultrassom',   '20000000-0000-4000-8000-000000000005', 20, 0,  'sala_exame', '60000000-0000-4000-8000-000000000004', true, false, 0, NULL, 0, 350),
 ('70000000-0000-4000-8000-000000000014', :A, '40808041-MAMO', 'Mamografia digital bilateral',         'exame', 'exame', 'mamografia',  '20000000-0000-4000-8000-000000000005', 20, 0,  'sala_exame', '60000000-0000-4000-8000-000000000005', true, false, 0, NULL, 0, 300),
 ('70000000-0000-4000-8000-000000000015', :A, '40809030-BIO',  'Biópsia de mama por agulha grossa guiada por US', 'exame', 'exame', 'ultrassom', '20000000-0000-4000-8000-000000000003', 45, 15, 'sala_exame', '60000000-0000-4000-8000-000000000009', false, false, 0, NULL, 0, 1900),
 ('70000000-0000-4000-8000-000000000016', :A, '40304361-LAB',  'Hemograma + bioquímica pré-quimio',    'exame', 'exame', 'laboratorio', '20000000-0000-4000-8000-000000000005', 10, 0,  'laboratorio','60000000-0000-4000-8000-000000000006', true, false, 0, NULL, 0, 180),
 ('70000000-0000-4000-8000-000000000017', :A, '41501012-IMRT', 'Radioterapia IMRT - fração',           'exame', 'exame', 'radioterapia','20000000-0000-4000-8000-000000000007', 15, 5,  'sala_exame', NULL, false, false, 0, NULL, 0, 950),
 ('70000000-0000-4000-8000-000000000020', :A, '30602238-MAST', 'Mastectomia radical modificada',       'cirurgia', 'cirurgia', NULL, '20000000-0000-4000-8000-000000000004', 180, 30, 'sala_cirurgica', '60000000-0000-4000-8000-000000000008', false, false, 90,  'enfermaria', 2, 28000),
 ('70000000-0000-4000-8000-000000000021', :A, '31003079-COLEC','Colectomia oncológica videolaparoscópica','cirurgia', 'cirurgia', NULL, '20000000-0000-4000-8000-000000000004', 240, 30, 'sala_cirurgica', '60000000-0000-4000-8000-000000000008', false, false, 120, 'uti', 1, 42000),
 ('70000000-0000-4000-8000-000000000030', :A, '20104219-QT',   'Sessão de quimioterapia endovenosa',   'medicacao', 'infusao', NULL, '20000000-0000-4000-8000-000000000001', 30, 15, 'infusao', '60000000-0000-4000-8000-000000000007', true, true, 0, NULL, 0, 900),
 ('70000000-0000-4000-8000-000000000031', :A, '20104227-IMU',  'Sessão de imunoterapia endovenosa',    'medicacao', 'infusao', NULL, '20000000-0000-4000-8000-000000000001', 30, 15, 'infusao', '60000000-0000-4000-8000-000000000007', true, true, 0, NULL, 0, 900),
 ('70000000-0000-4000-8000-000000000101', :B, '10101012-ONC1', 'Primeira consulta - Oncologia',        'consulta', 'primeira_consulta', NULL, '20000000-0000-4000-8000-000000000101', 40, 0, 'consultorio', NULL, true, false, 0, NULL, 0, 500);

INSERT INTO procedure_items (tenant_id, procedure_id, inventory_item_id, quantity, critical) VALUES
 (:A, '70000000-0000-4000-8000-000000000010', '80000000-0000-4000-8000-000000000001', 1, true),   -- PET: FDG
 (:A, '70000000-0000-4000-8000-000000000010', '80000000-0000-4000-8000-000000000004', 1, false),  -- PET: AVP
 (:A, '70000000-0000-4000-8000-000000000011', '80000000-0000-4000-8000-000000000002', 1, true),   -- TC: iodado
 (:A, '70000000-0000-4000-8000-000000000011', '80000000-0000-4000-8000-000000000004', 1, false),
 (:A, '70000000-0000-4000-8000-000000000012', '80000000-0000-4000-8000-000000000003', 1, true),   -- RM: gadolínio
 (:A, '70000000-0000-4000-8000-000000000015', '80000000-0000-4000-8000-000000000014', 1, true),   -- Biópsia: kit
 (:A, '70000000-0000-4000-8000-000000000020', '80000000-0000-4000-8000-000000000015', 1, true),   -- Mastectomia: expansor OPME
 (:A, '70000000-0000-4000-8000-000000000020', '80000000-0000-4000-8000-000000000017', 1, true),
 (:A, '70000000-0000-4000-8000-000000000021', '80000000-0000-4000-8000-000000000016', 1, true),   -- Colectomia: grampeador OPME
 (:A, '70000000-0000-4000-8000-000000000030', '80000000-0000-4000-8000-000000000005', 1, true),   -- QT: kit infusão
 (:A, '70000000-0000-4000-8000-000000000031', '80000000-0000-4000-8000-000000000004', 1, false);

-- Protocolos terapêuticos (duração dinâmica = pré-medicação + infusão + observação)
INSERT INTO therapy_protocols (id, tenant_id, procedure_id, code, name, premedication_minutes, infusion_minutes, observation_minutes, requires_bed) VALUES
 ('71000000-0000-4000-8000-000000000001', :A, '70000000-0000-4000-8000-000000000030', 'FOLFOX6',   'mFOLFOX6 (oxaliplatina + leucovorina + 5-FU bolus)', 30, 150, 30, false),
 ('71000000-0000-4000-8000-000000000002', :A, '70000000-0000-4000-8000-000000000030', 'AC',        'AC (doxorrubicina + ciclofosfamida)',                30, 90,  15, false),
 ('71000000-0000-4000-8000-000000000003', :A, '70000000-0000-4000-8000-000000000030', 'PACLI_SEM', 'Paclitaxel semanal',                                30, 60,  15, false),
 ('71000000-0000-4000-8000-000000000004', :A, '70000000-0000-4000-8000-000000000030', 'R-CHOP',    'R-CHOP (rituximabe 1ª infusão lenta)',               45, 300, 30, true),
 ('71000000-0000-4000-8000-000000000005', :A, '70000000-0000-4000-8000-000000000031', 'PEMBRO',    'Pembrolizumabe 200 mg a cada 21 dias',               15, 30,  15, false);

INSERT INTO protocol_items (tenant_id, protocol_id, inventory_item_id, quantity, critical) VALUES
 (:A, '71000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000006', 1, true),
 (:A, '71000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000007', 1, true),
 (:A, '71000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000008', 1, true),
 (:A, '71000000-0000-4000-8000-000000000002', '80000000-0000-4000-8000-000000000009', 1, true),
 (:A, '71000000-0000-4000-8000-000000000002', '80000000-0000-4000-8000-000000000010', 1, true),
 (:A, '71000000-0000-4000-8000-000000000003', '80000000-0000-4000-8000-000000000011', 1, true),
 (:A, '71000000-0000-4000-8000-000000000004', '80000000-0000-4000-8000-000000000012', 1, true),
 (:A, '71000000-0000-4000-8000-000000000004', '80000000-0000-4000-8000-000000000009', 1, true),
 (:A, '71000000-0000-4000-8000-000000000004', '80000000-0000-4000-8000-000000000010', 1, true),
 (:A, '71000000-0000-4000-8000-000000000005', '80000000-0000-4000-8000-000000000013', 2, true);

-- ---------------------------------------------------------------- regras de cobertura
-- Unimed Nacional: tudo coberto; imagem avançada, infusão e cirurgia exigem guia
INSERT INTO coverage_rules (tenant_id, insurer_id, plan_id, procedure_id, covered, requires_authorization, auth_lead_days, copay_amount, negotiated_price)
SELECT :A, '50000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000001', p.id, true,
       p.code IN ('41001060-PET','41101227-RM','40809030-BIO','30602238-MAST','31003079-COLEC','20104219-QT','20104227-IMU','41501012-IMRT'),
       CASE WHEN p.appointment_type = 'cirurgia' THEN 5 WHEN p.code = '41001060-PET' THEN 3 ELSE 1 END,
       CASE WHEN p.appointment_type = 'consulta' THEN 30 ELSE 0 END,
       round(p.price_particular * 0.7, 2)
FROM procedures p WHERE p.tenant_id = :A;
-- Unimed Básico: PET-CT e imunoterapia NÃO cobertos (rol mínimo), demais sem guia
INSERT INTO coverage_rules (tenant_id, insurer_id, plan_id, procedure_id, covered, requires_authorization, copay_amount, negotiated_price)
SELECT :A, '50000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000002', p.id,
       p.code NOT IN ('41001060-PET','20104227-IMU'),
       p.appointment_type IN ('cirurgia','medicacao'),
       CASE WHEN p.appointment_type IN ('consulta','exame') THEN 50 ELSE 0 END,
       round(p.price_particular * 0.6, 2)
FROM procedures p WHERE p.tenant_id = :A;
-- Bradesco: regra por convênio (plan_id NULL), guia para PET/RM/infusão/cirurgia
INSERT INTO coverage_rules (tenant_id, insurer_id, plan_id, procedure_id, covered, requires_authorization, auth_lead_days, negotiated_price)
SELECT :A, '50000000-0000-4000-8000-000000000003', NULL, p.id, true,
       p.appointment_type IN ('cirurgia','medicacao') OR p.code IN ('41001060-PET','41101227-RM'), 2,
       round(p.price_particular * 0.75, 2)
FROM procedures p WHERE p.tenant_id = :A;

-- ---------------------------------------------------------------- grade de agenda (seg–sex)
INSERT INTO schedule_templates (tenant_id, name, appointment_type, professional_id, specialty_id, room_id, equipment_id, procedure_ids, weekday, start_time, end_time, slot_minutes, allow_bot)
SELECT :A, x.name, x.t::appointment_type, x.prof, x.spec, x.room, x.eq, x.procs, d, x.st, x.et, x.slot, x.bot
FROM (VALUES
 ('Oncologia Clínica - Dra. Ana',  'consulta', '30000000-0000-4000-8000-000000000001'::uuid, '20000000-0000-4000-8000-000000000001'::uuid, '40000000-0000-4000-8000-000000000001'::uuid, NULL::uuid,
   ARRAY['70000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000002','70000000-0000-4000-8000-000000000005']::uuid[], '08:00'::time, '12:00'::time, 20, true, ARRAY[1,2,3,4,5]),
 ('Hematologia - Dr. Bruno',       'consulta', '30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000002', NULL,
   ARRAY['70000000-0000-4000-8000-000000000003']::uuid[], '13:00', '17:00', 20, true, ARRAY[1,2,3,4,5]),
 ('Mastologia - Dra. Carla',       'consulta', '30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000003', '40000000-0000-4000-8000-000000000003', NULL,
   ARRAY['70000000-0000-4000-8000-000000000004']::uuid[], '08:00', '12:00', 30, true, ARRAY[1,3,5]),
 ('Nutrição - Helena',             'consulta', '30000000-0000-4000-8000-000000000008', '20000000-0000-4000-8000-000000000006', '40000000-0000-4000-8000-000000000004', NULL,
   ARRAY['70000000-0000-4000-8000-000000000006']::uuid[], '08:00', '12:00', 30, false, ARRAY[1,3,5]),
 ('Psico-oncologia - Laura',       'consulta', '30000000-0000-4000-8000-000000000010', '20000000-0000-4000-8000-000000000006', '40000000-0000-4000-8000-000000000004', NULL,
   ARRAY['70000000-0000-4000-8000-000000000007']::uuid[], '08:00', '12:00', 30, false, ARRAY[1,3,5]),
 ('PET-CT',                        'exame', NULL, NULL, '40000000-0000-4000-8000-000000000010', '41000000-0000-4000-8000-000000000001',
   ARRAY['70000000-0000-4000-8000-000000000010']::uuid[], '07:00', '13:00', 30, true, ARRAY[1,2,3,4,5]),
 ('Tomografia',                    'exame', NULL, NULL, '40000000-0000-4000-8000-000000000011', '41000000-0000-4000-8000-000000000002',
   ARRAY['70000000-0000-4000-8000-000000000011']::uuid[], '07:00', '19:00', 30, true, ARRAY[1,2,3,4,5]),
 ('Ressonância',                   'exame', NULL, NULL, '40000000-0000-4000-8000-000000000012', '41000000-0000-4000-8000-000000000003',
   ARRAY['70000000-0000-4000-8000-000000000012']::uuid[], '08:00', '18:00', 45, true, ARRAY[1,2,3,4,5]),
 ('Ultrassonografia',              'exame', NULL, NULL, '40000000-0000-4000-8000-000000000013', '41000000-0000-4000-8000-000000000004',
   ARRAY['70000000-0000-4000-8000-000000000013']::uuid[], '08:00', '12:00', 20, true, ARRAY[1,2,3,4,5]),
 ('Biópsia mamária - Dra. Carla',  'exame', '30000000-0000-4000-8000-000000000003', NULL, '40000000-0000-4000-8000-000000000013', '41000000-0000-4000-8000-000000000004',
   ARRAY['70000000-0000-4000-8000-000000000015']::uuid[], '13:00', '17:00', 60, false, ARRAY[2,4]),
 ('Mamografia',                    'exame', NULL, NULL, '40000000-0000-4000-8000-000000000014', '41000000-0000-4000-8000-000000000005',
   ARRAY['70000000-0000-4000-8000-000000000014']::uuid[], '08:00', '17:00', 20, true, ARRAY[1,2,3,4,5]),
 ('Coleta Laboratório',            'exame', NULL, NULL, '40000000-0000-4000-8000-000000000015', '41000000-0000-4000-8000-000000000006',
   ARRAY['70000000-0000-4000-8000-000000000016']::uuid[], '06:30', '10:00', 10, true, ARRAY[1,2,3,4,5,6]),
 ('Radioterapia - Acelerador linear', 'exame', NULL, NULL, '40000000-0000-4000-8000-000000000016', '41000000-0000-4000-8000-000000000007',
   ARRAY['70000000-0000-4000-8000-000000000017']::uuid[], '07:00', '19:00', 20, false, ARRAY[1,2,3,4,5]),
 ('Centro Cirúrgico - Dr. Diego',  'cirurgia', '30000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000004', '40000000-0000-4000-8000-000000000020', NULL,
   NULL, '07:00', '19:00', 60, false, ARRAY[1,2,3,4,5]),
 ('Central de Infusão',            'medicacao', NULL, NULL, '40000000-0000-4000-8000-000000000030', NULL,
   NULL, '07:00', '19:00', 30, true, ARRAY[1,2,3,4,5])
) x(name, t, prof, spec, room, eq, procs, st, et, slot, bot, days)
CROSS JOIN LATERAL unnest(x.days) d;

-- ---------------------------------------------------------------- jornadas multidisciplinares (ADR-060)
INSERT INTO care_pathways (id, tenant_id, code, name, mode, max_gap_minutes) VALUES
 ('7a000000-0000-4000-8000-000000000001', :A, 'MAMA-1A', 'Primeira consulta de mama: mastologia, nutrição e psico-oncologia', 'sequencial', 30),
 ('7a000000-0000-4000-8000-000000000002', :A, 'CONJ-SUP', 'Consulta conjunta de suporte: nutrição e psico-oncologia', 'conjunta', 0);
INSERT INTO care_pathway_steps (tenant_id, pathway_id, position, procedure_id) VALUES
 (:A, '7a000000-0000-4000-8000-000000000001', 1, '70000000-0000-4000-8000-000000000004'),
 (:A, '7a000000-0000-4000-8000-000000000001', 2, '70000000-0000-4000-8000-000000000006'),
 (:A, '7a000000-0000-4000-8000-000000000001', 3, '70000000-0000-4000-8000-000000000007'),
 (:A, '7a000000-0000-4000-8000-000000000002', 1, '70000000-0000-4000-8000-000000000006'),
 (:A, '7a000000-0000-4000-8000-000000000002', 2, '70000000-0000-4000-8000-000000000007');

-- Tenant B: uma agenda simples
INSERT INTO schedule_templates (tenant_id, name, appointment_type, professional_id, specialty_id, room_id, weekday, start_time, end_time, slot_minutes)
SELECT :B, 'Oncologia - Dr. Igor', 'consulta', '30000000-0000-4000-8000-000000000101', '20000000-0000-4000-8000-000000000101',
       '40000000-0000-4000-8000-000000000101', d, '09:00', '12:00', 30 FROM generate_series(1,5) d;

-- ---------------------------------------------------------------- pacientes
INSERT INTO patients (id, tenant_id, name, cpf, birth_date, phone_whatsapp, medical_record, insurer_id, plan_id, card_number, card_valid_until) VALUES
 ('90000000-0000-4000-8000-000000000001', :A, 'Maria Aparecida da Silva', '52998224725', '1968-03-14', '+5511999990001', 'PR-000101',
   '50000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000001', '0 994 000012345678 0', (date_trunc('month', current_date) + interval '13 months' - interval '1 day')::date),
 ('90000000-0000-4000-8000-000000000002', :A, 'João Batista Pereira',     '16899535009', '1955-07-02', '+5511999990002', 'PR-000102',
   '50000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000002', '0 994 000098765432 1', (date_trunc('month', current_date) + interval '7 months' - interval '1 day')::date),
 ('90000000-0000-4000-8000-000000000003', :A, 'Ana Luiza Costa',          '39053344705', '1980-11-23', '+5511999990003', 'PR-000103',
   '50000000-0000-4000-8000-000000000003', '51000000-0000-4000-8000-000000000003', '778899001122', '2026-01-31'),   -- carteirinha VENCIDA
 ('90000000-0000-4000-8000-000000000004', :A, 'Pedro Henrique Alves',     '71428793860', '1972-05-09', '+5511999990004', 'PR-000104',
   '50000000-0000-4000-8000-000000000001', NULL, NULL, NULL),                                                      -- particular c/ pendência
 ('90000000-0000-4000-8000-000000000101', :B, 'Maria Aparecida da Silva', '52998224725', '1968-03-14', '+5511999990001', 'OV-0001',
   '50000000-0000-4000-8000-000000000101', NULL, NULL, NULL);   -- mesmo CPF em outro tenant: isolado

-- Pendência financeira do Pedro (consulta particular realizada há 30 dias, não paga)
WITH ap AS (
  INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, specialty_id, professional_id, room_id,
                            start_at, end_at, source, created_by)
  VALUES (:A, 'ONC-HIST-000001', 'consulta', 'primeira_consulta', 'realizado', '90000000-0000-4000-8000-000000000004',
          '70000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001',
          '40000000-0000-4000-8000-000000000001', date_trunc('day', now()) - interval '30 days' + interval '11 hours',
          date_trunc('day', now()) - interval '30 days' + interval '11 hours 40 minutes', 'recepcao', 'seed')
  RETURNING id, patient_id)
INSERT INTO financial_records (tenant_id, appointment_id, patient_id, insurer_id, status, amount_expected)
SELECT :A, id, patient_id, '50000000-0000-4000-8000-000000000001', 'particular_pendente', 650 FROM ap;

-- ---------------------------------------------------------------- webhooks (plataforma WhatsApp)
INSERT INTO webhook_subscriptions (tenant_id, url, secret, events) VALUES
 (:A, 'http://localhost:4010/webhooks/ligasystem', 'whsec_demo_esperanca', '{*}'),
 (:B, 'http://localhost:4010/webhooks/ligasystem', 'whsec_demo_oncovida',  '{*}');

-- Quebras de linha reais nos textos de WhatsApp
UPDATE preparos SET whatsapp_text = replace(whatsapp_text, '\n', E'\n');

-- ---------------------------------------------------------------- CNS (Cartão Nacional de Saúde) para a APAC/SUS
UPDATE patients SET cns = '168725384710003' WHERE id = '90000000-0000-4000-8000-000000000001';   -- Maria
UPDATE professionals SET cns = '200000000170006' WHERE id = '30000000-0000-4000-8000-000000000009';   -- Dra. Júlia (radio-oncologista)
UPDATE professionals SET cns = '700000000000005' WHERE id = '30000000-0000-4000-8000-000000000001';   -- Dra. Ana (oncologia clínica)

-- Manutenção: planos de preventiva/calibração (um vencido, um a vencer, um em dia)
INSERT INTO maintenance_plans (id, tenant_id, equipment_id, name, kind, interval_days, last_done_on, created_by) VALUES
 ('43000000-0000-4000-8000-000000000001', :A, '41000000-0000-4000-8000-000000000007', 'Controle de qualidade mensal (dosimetria)', 'calibracao', 30, current_date - 35, 'seed'),
 ('43000000-0000-4000-8000-000000000002', :A, '41000000-0000-4000-8000-000000000001', 'Preventiva trimestral do fabricante',       'preventiva', 90, current_date - 80, 'seed'),
 ('43000000-0000-4000-8000-000000000003', :A, '41000000-0000-4000-8000-000000000002', 'Preventiva semestral',                      'preventiva', 180, current_date - 20, 'seed');

-- Compras: fornecedor de demonstração e um insumo abaixo do mínimo (aparece na sugestão de compra)
INSERT INTO suppliers (id, tenant_id, name, cnpj, email, phone) VALUES
 ('44000000-0000-4000-8000-000000000001', :A, 'Distribuidora Hospitalar Demo', '11222333000181', 'pedidos@distribuidora.example', '+551130000001');
INSERT INTO inventory_items (id, tenant_id, code, name, category, unit, quantity_on_hand, min_stock, lot, expires_at) VALUES
 ('80000000-0000-4000-8000-000000000030', :A, 'INS-SF100', 'Soro fisiológico 0,9% 100 mL', 'insumo', 'fr', 8, 20, 'SF-2601', (date_trunc('month', current_date) + interval '11 months' - interval '1 day')::date);

-- SUS BPA: o SUS como fonte pagadora (consultas e exames sem autorização prévia), SIGTAP/instrumento dos procedimentos
-- e CBO dos médicos. Códigos de demonstração: confira na tabela SIGTAP vigente antes de usar em produção.
INSERT INTO insurers (id, tenant_id, name, ans_code, kind) VALUES
 ('50000000-0000-4000-8000-000000000004', :A, 'SUS', NULL, 'sus');
INSERT INTO coverage_rules (tenant_id, insurer_id, plan_id, procedure_id, covered, requires_authorization, negotiated_price)
SELECT :A, '50000000-0000-4000-8000-000000000004', NULL, p.id, true, false, 0
  FROM procedures p WHERE p.tenant_id = :A AND p.appointment_type IN ('consulta','exame','medicacao');
UPDATE procedures SET sigtap_code = '0301010072', sus_instrument = 'bpa_i'                        -- consulta médica em atenção especializada
 WHERE tenant_id = :A AND appointment_type = 'consulta';
UPDATE procedures SET sigtap_code = '0202020380', sus_instrument = 'bpa_c', sus_cbo = '221205' WHERE id = '70000000-0000-4000-8000-000000000016';   -- hemograma
UPDATE procedures SET sigtap_code = '0205020046', sus_instrument = 'bpa_i' WHERE id = '70000000-0000-4000-8000-000000000013';   -- US abdome total
UPDATE procedures SET sigtap_code = '0206020031', sus_instrument = 'bpa_i' WHERE id = '70000000-0000-4000-8000-000000000011';   -- TC de tórax
UPDATE procedures SET sigtap_code = '0304050016', sus_instrument = 'apac'  WHERE id IN ('70000000-0000-4000-8000-000000000030',
                                                                                         '70000000-0000-4000-8000-000000000031'); -- quimioterapia (APAC)
UPDATE procedures SET sigtap_code = '0304010286', sus_instrument = 'apac'  WHERE id = '70000000-0000-4000-8000-000000000017';   -- radioterapia (APAC)
UPDATE professionals SET cbo = '225121' WHERE id = '30000000-0000-4000-8000-000000000001';   -- Dra. Ana: médico oncologista clínico
UPDATE professionals SET cbo = '225255' WHERE id = '30000000-0000-4000-8000-000000000003';   -- Dra. Carla: médico mastologista

-- ---------------------------------------------------------------- CME: caixas cirúrgicas (começam sujas, a esterilizar)
INSERT INTO cme_kits (id, tenant_id, code, name, kind) VALUES
 ('44000000-0000-4000-8000-000000000001', :A, 'CX-MAMA-01', 'Caixa de mastectomia 01', 'caixa'),
 ('44000000-0000-4000-8000-000000000002', :A, 'CX-MAMA-02', 'Caixa de mastectomia 02', 'caixa'),
 ('44000000-0000-4000-8000-000000000003', :A, 'PCT-BIOP-01', 'Pacote de biópsia 01', 'pacote');

-- Agência transfusional: bolsas de demonstração recebidas do hemocentro
INSERT INTO blood_units (id, tenant_id, bag_number, component, abo, rh, volume_ml, irradiated, leukoreduced, expires_at, supplier, received_by) VALUES
 ('45000000-0000-4000-8000-000000000001', :A, 'HC-26-100001', 'hemacias', 'O', 'neg', 290, true,  true,  now() + interval '30 days', 'Hemocentro Regional', 'seed'),
 ('45000000-0000-4000-8000-000000000002', :A, 'HC-26-100002', 'hemacias', 'O', 'pos', 300, false, true,  now() + interval '25 days', 'Hemocentro Regional', 'seed'),
 ('45000000-0000-4000-8000-000000000003', :A, 'HC-26-100003', 'hemacias', 'A', 'pos', 280, true,  true,  now() + interval '20 days', 'Hemocentro Regional', 'seed'),
 ('45000000-0000-4000-8000-000000000004', :A, 'HC-26-100004', 'hemacias', 'B', 'pos', 285, false, false, now() + interval '15 days', 'Hemocentro Regional', 'seed'),
 ('45000000-0000-4000-8000-000000000005', :A, 'HC-26-200001', 'plaquetas', 'A', 'pos', 250, true,  true,  now() + interval '3 days',  'Hemocentro Regional', 'seed'),
 ('45000000-0000-4000-8000-000000000006', :A, 'HC-26-200002', 'plaquetas', 'O', 'pos', 240, true,  true,  now() + interval '30 hours', 'Hemocentro Regional', 'seed'),
 ('45000000-0000-4000-8000-000000000007', :A, 'HC-26-300001', 'plasma', 'AB', 'pos', 200, false, false, now() + interval '300 days', 'Hemocentro Regional', 'seed');

-- Prescrição de quimioterapia: drogas e doses de referência dos protocolos de demonstração
INSERT INTO protocol_drugs (tenant_id, protocol_id, position, drug, inventory_item_id, dose, dose_unit, route, days, infusion, max_dose_mg, cumulative_limit_mg_m2) VALUES
 (:A, '71000000-0000-4000-8000-000000000001', 1, 'Oxaliplatina',             '80000000-0000-4000-8000-000000000006', 85,   'mg/m2', 'IV', 'D1', 'SG 5% 500 mL em 2 h', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000001', 2, 'Leucovorina cálcica',      '80000000-0000-4000-8000-000000000007', 400,  'mg/m2', 'IV', 'D1', 'SG 5% 250 mL em 2 h', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000001', 3, 'Fluorouracil (bolus)',     '80000000-0000-4000-8000-000000000008', 400,  'mg/m2', 'IV', 'D1', 'bolus', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000001', 4, 'Fluorouracil (infusor)',   '80000000-0000-4000-8000-000000000008', 2400, 'mg/m2', 'IV', 'D1-D2', 'infusor 46 h', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000002', 1, 'Doxorrubicina',            '80000000-0000-4000-8000-000000000009', 60,   'mg/m2', 'IV', 'D1', 'SF 0,9% 100 mL em 15 min', NULL, 450),
 (:A, '71000000-0000-4000-8000-000000000002', 2, 'Ciclofosfamida',           '80000000-0000-4000-8000-000000000010', 600,  'mg/m2', 'IV', 'D1', 'SF 0,9% 250 mL em 1 h', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000003', 1, 'Paclitaxel',               '80000000-0000-4000-8000-000000000011', 80,   'mg/m2', 'IV', 'D1', 'SF 0,9% 250 mL em 1 h', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000004', 1, 'Rituximabe',               '80000000-0000-4000-8000-000000000012', 375,  'mg/m2', 'IV', 'D1', 'SF 0,9% 500 mL, infusão escalonada', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000004', 2, 'Ciclofosfamida',           '80000000-0000-4000-8000-000000000010', 750,  'mg/m2', 'IV', 'D1', 'SF 0,9% 250 mL em 1 h', NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000004', 3, 'Doxorrubicina',            '80000000-0000-4000-8000-000000000009', 50,   'mg/m2', 'IV', 'D1', 'SF 0,9% 100 mL em 15 min', NULL, 450),
 (:A, '71000000-0000-4000-8000-000000000004', 4, 'Vincristina',              NULL,                                    1.4,  'mg/m2', 'IV', 'D1', 'SF 0,9% 50 mL em 10 min', 2, NULL),
 (:A, '71000000-0000-4000-8000-000000000004', 5, 'Prednisona',               NULL,                                    100,  'mg',    'VO', 'D1-D5', NULL, NULL, NULL),
 (:A, '71000000-0000-4000-8000-000000000005', 1, 'Pembrolizumabe',           '80000000-0000-4000-8000-000000000013', 200,  'mg',    'IV', 'D1', 'SF 0,9% 100 mL em 30 min', NULL, NULL);
