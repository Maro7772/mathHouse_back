-- =====================================================================================================
-- Prices for students abroad (MariaDB 10.3, production) — run BEFORE deploying the new backend.
--
-- Students in Egypt keep the EGP price. Students abroad see the USD price in their own currency and pay
-- by bank transfer only (payment methods with "Show to students abroad" switched on).
--   paymentMethod.available_abroad  — the new switch (off for every existing method)
--   payment.currency                — the currency the student saw and paid in (EGP for every old payment)
--   payment.currency_amount         — the amount in that currency (empty for old payments; `amount` stays EGP)
--   packages.price_usd / answers_price_usd — the packages' global price (0 until you set it in Store → Packages)
--   paymentMethod.bank_details / account_currency — the bank account shown to students (Bank transfer method)
-- Safe to run twice.
-- =====================================================================================================

ALTER TABLE `paymentMethod`
  ADD COLUMN IF NOT EXISTS `available_abroad` TINYINT(1) NOT NULL DEFAULT 0;

ALTER TABLE `payment`
  ADD COLUMN IF NOT EXISTS `currency` VARCHAR(3) NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS `currency_amount` DECIMAL(12,2) NULL;

-- packages get a global (USD) price next to the local EGP price, like courses / chapters / lessons
ALTER TABLE `packages`
  ADD COLUMN IF NOT EXISTS `price_usd` DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS `answers_price_usd` DECIMAL(10,2) NOT NULL DEFAULT 0.00;

-- the bank account a "Bank transfer" method shows to students, and the account's currency
ALTER TABLE `paymentMethod`
  ADD COLUMN IF NOT EXISTS `bank_details` TEXT NULL,
  ADD COLUMN IF NOT EXISTS `account_currency` VARCHAR(3) NULL;

-- check
SELECT name, type, isActive, available_abroad, account_currency FROM paymentMethod;
-- Then, in admin → Payments → Payment methods: add a "Bank Transfer" method (type Manual) with your bank
-- account details, switch on "Show to students abroad", and switch it OFF on InstaPay / Vodafone Cash.
