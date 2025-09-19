(function () {
  "use strict";

  // --- Configuration ---
  let extension = {
    enabled: false,
    configurations: [], // Will be loaded from storage
    currentConfig: null,
    SEATS_TO_SELECT_NUM: 3,
    AVOID_EDGE_SEATS_COUNT: 8,
    scheduledTime: null, // Time to start working
    scheduledTimeoutId: null, // For tracking scheduled timeout

    // Constants
    MAX_SYSTEM_SELECTABLE_SEATS: 4, // System limit for a single booking transaction
    CLICK_BATCH_DELAY_MS: 10, //  REDUCED from 50ms - Tiny delay between initiating clicks in a batch
    POST_BATCH_RETRY_DELAY_MS: 50, //  REDUCED from 200ms - Minimum delay for DOM updates
    SEAT_CONFIRMATION_TIMEOUT_MS: 2000, //  REDUCED from 3500ms - Maximum time to wait for seat confirmation
    SEAT_MAP_LOAD_TIMEOUT_MS: 5000, //  REDUCED from 10000ms - Maximum wait for seat map to load
    EARLY_BOOKING_RETRY_DELAY_MS: 1000, // Delay before retrying book now after early booking popup

    // State
    mainObserver: null,
    seatSelectionInProgress: false,
    seatMapObserver: null,
    attemptedSeatTitlesInThisRun: new Set(), // Tracks seats clicked in the current selectSeats() invocation
    earlyBookingRetryCount: 0, // Track early booking popup retries
    MAX_EARLY_BOOKING_RETRIES: 10, // Maximum number of retries for early booking popup
  };

  // --- Utility Functions ---
  function R_LOG(message) {
    console.log(`[RailAutoBook] ${message}`);
  }
  function R_WARN(message) {
    console.warn(`[RailAutoBook] ${message}`);
  }
  function R_ERR(message) {
    console.error(`[RailAutoBook] ${message}`);
  }

  // Check if element exists and is ready
  function elementReady(selector) {
    return new Promise((resolve) => {
      const el = document.querySelector(selector);
      if (el) {
        resolve(el);
        return;
      }

      const observer = new MutationObserver(() => {
        const el = document.querySelector(selector);
        if (el) {
          observer.disconnect();
          resolve(el);
        }
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true,
      });
    });
  }

  // Handle service charge popup that appears after bogie selection
  async function handleServiceChargePopup() {
    const popup = document.querySelector(
      ".swal2-popup.swal2-modal.swal2-icon-info.swal2-show"
    );

    if (!popup) {
      return false;
    }

    const message =
      popup.querySelector(".swal2-html-container")?.textContent || "";

    // Check if this is the service charge popup
    if (
      message.includes("Additional")
      // message.includes("Service Charge") &&
      // message.includes("20%")
    ) {
      R_LOG("Service charge popup detected. Clicking OKAY to proceed...");

      const okayButton = popup.querySelector("button.swal2-confirm");
      if (okayButton) {
        okayButton.click();
        R_LOG("✓ Service charge popup OKAY button clicked");

        // Wait a moment for the popup to disappear and seat map to load
        await new Promise((r) => setTimeout(r, 500));
        return true;
      } else {
        R_WARN("Service charge popup found but OKAY button not found");
      }
    }

    return false;
  }

  // Handle early booking popup - optimized for reliability
  async function handleEarlyBookingPopup(trainConfig) {
    if (!extension.enabled) {
      R_LOG("Extension disabled - aborting popup handling");
      return false;
    }

    // Always log attempt for debugging
    R_LOG(
      `Checking for early booking popup (Attempt ${
        extension.earlyBookingRetryCount + 1
      })`
    );

    // Double check if popup exists with multiple selectors to be sure
    const popup = document.querySelector(
      ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
    );
    if (!popup) {
      R_LOG("No popup detected.");
      return false;
    }

    // Find the confirm button in multiple ways to ensure we get it
    let confirmButton = document.querySelector("button.swal2-confirm");
    if (!confirmButton) {
      confirmButton = Array.from(document.querySelectorAll("button")).find(
        (btn) =>
          btn.textContent.includes("OK") || btn.textContent.includes("OKAY")
      );
    }

    if (!confirmButton) {
      R_WARN(
        "Popup detected but no confirm button found using multiple methods."
      );
      // Try to find ANY button in the popup as a fallback
      confirmButton = popup.querySelector("button");
      if (!confirmButton) {
        R_ERR("No button found in popup. Cannot proceed.");
        return false;
      }
    }

    const message =
      popup.querySelector(".swal2-html-container")?.textContent || "";
    R_LOG(`Popup message: "${message.trim()}"`);

    if (
      message.includes("please try later") ||
      message.includes("will be available from")
    ) {
      R_LOG(`✓ Early booking popup confirmed: "${message.trim()}"`);

      // Click the OKAY button using multiple methods
      R_LOG(
        `Clicking OKAY button on early booking popup (Attempt ${++extension.earlyBookingRetryCount})`
      );

      // Method 1: Standard click
      confirmButton.click();

      // Wait a tiny bit
      await new Promise((r) => setTimeout(r, 20));

      // Check if popup still exists
      const popupStillExists = document.querySelector(
        ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
      );
      if (popupStillExists) {
        R_WARN(
          "Popup still exists after standard click. Trying advanced methods."
        );

        // Method 2: Dispatch mouse event
        confirmButton.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            view: window,
          })
        );

        await new Promise((r) => setTimeout(r, 20));

        // Method 3: Direct JavaScript execution
        if (
          document.querySelector(
            ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
          )
        ) {
          try {
            R_WARN("Popup persists. Trying direct script execution.");
            // Sometimes the button is connected to Swal's internal close function
            const closeButton = document.querySelector("button.swal2-confirm");
            if (closeButton) {
              // Try to trigger any attached event handlers
              for (const eventType of ["mousedown", "mouseup", "click"]) {
                closeButton.dispatchEvent(
                  new Event(eventType, { bubbles: true })
                );
              }
            }
          } catch (e) {
            R_ERR(`Error during script execution: ${e.message}`);
          }
        }
      }

      // Immediately try to find book button again
      if (trainConfig) {
        R_LOG(
          `Retrying book now for ${trainConfig.trainName} - ${trainConfig.seatClass}`
        );
        retryBookNowAfterEarlyPopup(trainConfig);
      }
      return true;
    }

    R_LOG("Popup exists but doesn't match early booking message pattern.");
    return false;
  }

  // Retry book now after early popup is dismissed - with aggressive retry
  async function retryBookNowAfterEarlyPopup(config) {
    // Immediate check if popup still exists - might need to click it again
    const popupStillExists = document.querySelector(
      ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
    );

    if (popupStillExists) {
      R_WARN("Popup still exists after handling - retrying immediately");

      // Try again with a direct approach
      const okayButton = popupStillExists.querySelector("button.swal2-confirm");
      if (okayButton) {
        R_LOG("Found OKAY button again, clicking directly");
        okayButton.click();

        // Give a tiny moment for DOM updates - absolute minimum
        await new Promise((r) => setTimeout(r, 50));
      }

      // Check yet again
      if (
        document.querySelector(
          ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
        )
      ) {
        R_LOG("Popup persists, trying formal handler");
        await handleEarlyBookingPopup(config);
        return;
      }
    }

    R_LOG("Popup cleared, finding BOOK NOW button");

    // Find the BOOK NOW button again, with detailed logging
    const trainHeaders = document.querySelectorAll("h2");
    R_LOG(`Found ${trainHeaders.length} train headers on page`);

    for (const h2 of trainHeaders) {
      if (h2.textContent.includes(config.trainName)) {
        R_LOG(`Found matching train: ${h2.textContent}`);
        const trainCard = h2.closest(".trip-name")?.parentElement;

        if (trainCard) {
          const seatBlocks = trainCard.querySelectorAll(".seat-class-and-fare");
          R_LOG(`Found ${seatBlocks.length} seat blocks for this train`);

          for (const seat of seatBlocks) {
            const seatClassName = seat
              .querySelector(".seat-class-name")
              ?.textContent.trim();

            if (seatClassName === config.seatClass) {
              R_LOG(`Found matching seat class: ${seatClassName}`);

              const bookBtn = seat
                .closest(".seat-class-and-fare")
                ?.nextElementSibling?.querySelector(".book-now-btn");

              if (bookBtn) {
                R_LOG(`Found BOOK NOW button, disabled: ${bookBtn.disabled}`);

                if (!bookBtn.disabled) {
                  R_LOG(
                    `Retrying BOOK NOW button for ${config.trainName} - ${config.seatClass}!`
                  );
                  bookBtn.click();

                  // Check immediately for popup again
                  const popupReappeared = document.querySelector(
                    ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
                  );

                  if (popupReappeared) {
                    R_LOG(
                      "Popup appeared again immediately after clicking BOOK NOW"
                    );
                    await handleEarlyBookingPopup(config);
                  } else {
                    R_LOG(
                      "No popup after BOOK NOW, proceeding to bogie selection"
                    );
                    selectBestBogie();
                  }
                  return;
                }
              } else {
                R_WARN("Could not find BOOK NOW button for matched class");
              }
            }
          }
        }
      }
    }

    // If we get here, check for popup again to be sure
    const popupReappeared = document.querySelector(
      ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
    );

    if (popupReappeared) {
      R_LOG("Popup reappeared after searching for BOOK NOW button");
      await handleEarlyBookingPopup(config);
      return;
    }

    // Restart observing to catch when button becomes available
    R_LOG("Book now button not found after popup. Continuing observation.");
    startObserving();
  }

  // Load configurations from storage
  function loadConfigurations() {
    chrome.storage.sync.get(
      ["enabled", "trainConfigurations", "scheduledTime"],
      function (data) {
        const wasEnabled = extension.enabled;
        extension.enabled = data.enabled || false;
        extension.configurations = data.trainConfigurations || [];
        extension.scheduledTime = data.scheduledTime || null;

        if (extension.enabled) {
          R_LOG(
            `Extension enabled with ${extension.configurations.length} configurations loaded`
          );

          // Start the heartbeat
          setupHeartbeat();

          // If scheduled time exists, start the timer
          if (extension.scheduledTime) {
            setupScheduledBooking();
          } else {
            // If no scheduled time, start observing now
            startObserving();

            // If this was just enabled (not initial page load), check for trains immediately
            if (!wasEnabled) {
              R_LOG(
                "Extension was just enabled - immediately checking for trains"
              );
              immediatelyCheckForTrains();
            }
          }
        } else {
          R_LOG("Extension is disabled in settings");

          // Important: Stop ALL active processes
          stopObserving();
          clearScheduledBooking();
          clearHeartbeat();

          // Clear any pending async operations
          if (extension.scheduledTimeoutId) {
            clearTimeout(extension.scheduledTimeoutId);
            extension.scheduledTimeoutId = null;
          }
        }
      }
    );
  }

  // Setup scheduled booking timer
  function setupScheduledBooking() {
    // Clear any existing scheduled task
    clearScheduledBooking();

    if (!extension.scheduledTime) return;

    // Parse the scheduled time
    const targetTime = new Date(extension.scheduledTime);
    const now = new Date();

    // Calculate milliseconds until scheduled time
    let timeUntilBooking = targetTime - now;

    // If time is already past, don't schedule
    if (timeUntilBooking <= 0) {
      R_LOG("Scheduled time has already passed. Starting immediately.");
      startObserving();
      immediatelyCheckForTrains();
      return;
    }

    R_LOG(
      `Scheduled booking set for ${targetTime.toLocaleString()}, in ${Math.round(
        timeUntilBooking / 1000
      )} seconds`
    );

    // Schedule to start at the specified time
    extension.scheduledTimeoutId = setTimeout(() => {
      R_LOG(" Scheduled time reached! Starting observations.");
      startObserving();
      immediatelyCheckForTrains();
    }, timeUntilBooking);
  }

  // Clear any scheduled booking timer
  function clearScheduledBooking() {
    if (extension.scheduledTimeoutId) {
      clearTimeout(extension.scheduledTimeoutId);
      extension.scheduledTimeoutId = null;
      R_LOG("Cleared scheduled timer.");
    }
  }

  // Immediately check for trains when enabled without schedule
  async function immediatelyCheckForTrains() {
    if (!extension.enabled) return;

    R_LOG("Immediately checking for matching trains...");
    extension.earlyBookingRetryCount = 0; // Reset retry counter

    // Check for trains on the current page
    const trainHeaders = document.querySelectorAll("h2");

    // Process each configuration
    for (const config of extension.configurations) {
      for (const h2 of trainHeaders) {
        if (h2.textContent.includes(config.trainName)) {
          const trainCard = h2.closest(".trip-name")?.parentElement;
          if (trainCard) {
            const seatBlocks = trainCard.querySelectorAll(
              ".seat-class-and-fare"
            );
            for (const seat of seatBlocks) {
              if (
                seat.querySelector(".seat-class-name")?.textContent.trim() ===
                config.seatClass
              ) {
                const bookBtn = seat
                  .closest(".seat-class-and-fare")
                  ?.nextElementSibling?.querySelector(".book-now-btn");
                if (bookBtn && !bookBtn.disabled) {
                  R_LOG(
                    ` BOOK NOW button found for ${config.trainName} - ${config.seatClass}! Clicking...`
                  );

                  // Set current configuration before clicking
                  extension.currentConfig = config;
                  extension.SEATS_TO_SELECT_NUM = config.seatCount;
                  extension.AVOID_EDGE_SEATS_COUNT = config.avoidEdgeSeats || 8;

                  // Click the BOOK NOW button
                  bookBtn.click();

                  // Stop observing during booking process
                  if (extension.mainObserver)
                    extension.mainObserver.disconnect();

                  // Wait a moment to see if early booking popup appears
                  await new Promise((r) => setTimeout(r, 1000));
                  const popupHandled = await handleEarlyBookingPopup(config);

                  if (!popupHandled) {
                    // No popup appeared, proceed with regular flow
                    selectBestBogie();
                  }
                  return;
                } else {
                  window.location.reload();
                }
              }
            }
          }
        }
      }
    }

    // Check if we're already on the seat selection page
    if (document.querySelector("#select-bogie") && extension.currentConfig) {
      R_LOG("Already on seat selection page. Starting bogie/seat selection.");
      selectBestBogie();
    } else {
      R_LOG(
        "No matching trains found in immediate check. Will continue observing for changes."
      );
    }
  }

  function getSeatNumber(seatTitle) {
    if (!seatTitle) return null;
    const match = seatTitle.match(/(\d+)$/);
    return match ? parseInt(match[1], 10) : null;
  }

  function getAvailableSeatElements() {
    // Available, not selected by us, not booked by others, not pending, not disabled
    return Array.from(
      document.querySelectorAll(
        ".seat-wrapper button.btn-seat.seat-available:not(.seat-selected):not(.seat-booked):not(.request_pending)"
      )
    ).filter((btn) => !btn.disabled);
  }

  async function clickSeatAndWait(seatElement) {
    if (!seatElement || seatElement.disabled) {
      R_WARN(
        `Seat ${
          seatElement ? seatElement.title : "unknown"
        } is not clickable or undefined.`
      );
      return {
        title: seatElement ? seatElement.title : "unknown",
        success: false,
        reason: "not_clickable",
      };
    }

    R_LOG(`Attempting to click seat: ${seatElement.title}`);
    seatElement.click();

    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        R_WARN(
          `Timeout waiting for seat ${seatElement.title} to be selected after ${extension.SEAT_CONFIRMATION_TIMEOUT_MS}ms.`
        );
        observer.disconnect();
        resolve({
          title: seatElement.title,
          success: false,
          reason: "timeout",
        });
      }, extension.SEAT_CONFIRMATION_TIMEOUT_MS);

      const observer = new MutationObserver((mutationsList, obs) => {
        for (const mutation of mutationsList) {
          if (
            mutation.type === "attributes" &&
            mutation.attributeName === "class"
          ) {
            const targetNode = mutation.target;
            if (targetNode.classList.contains("seat-selected")) {
              R_LOG(` Seat ${targetNode.title} successfully selected!`);
              clearTimeout(timeoutId);
              obs.disconnect();
              resolve({ title: targetNode.title, success: true });
              return;
            }
            if (
              targetNode.classList.contains("seat-booked") ||
              targetNode.disabled
            ) {
              R_WARN(
                `Seat ${targetNode.title} became booked or disabled after click.`
              );
              clearTimeout(timeoutId);
              obs.disconnect();
              resolve({
                title: targetNode.title,
                success: false,
                reason: "booked_or_disabled",
              });
              return;
            }
          }
        }
      });
      observer.observe(seatElement, { attributes: true });
    });
  }

  function pickSeatsWithStrategy(allAvailableSeats, numToPick) {
    let seatsToClickObjects = [];
    if (numToPick <= 0 || allAvailableSeats.length === 0)
      return seatsToClickObjects;

    // Ensure allAvailableSeats are in the {element, title, number} format
    const formattedAvailableSeats = allAvailableSeats
      .map((el) => ({
        element: el,
        title: el.title,
        number: getSeatNumber(el.title),
      }))
      .filter((s) => s.number !== null)
      .sort((a, b) => a.number - b.number);

    if (formattedAvailableSeats.length === 0) return seatsToClickObjects;

    const maxSeatNum = Math.max(
      ...formattedAvailableSeats.map((s) => s.number),
      0
    );
    const estimatedBogieSize = maxSeatNum > 0 ? maxSeatNum : 54;

    let preferredSeats = formattedAvailableSeats.filter(
      (seat) =>
        seat.number > extension.AVOID_EDGE_SEATS_COUNT &&
        seat.number <= estimatedBogieSize - extension.AVOID_EDGE_SEATS_COUNT
    );

    // Tier 1.1: Serial in Preferred
    if (preferredSeats.length >= numToPick) {
      for (let i = 0; i <= preferredSeats.length - numToPick; i++) {
        let potentialGroup = preferredSeats.slice(i, i + numToPick);
        let isSerial = true;
        for (let j = 0; j < potentialGroup.length - 1; j++) {
          if (potentialGroup[j + 1].number !== potentialGroup[j].number + 1) {
            isSerial = false;
            break;
          }
        }
        if (isSerial) return potentialGroup;
      }
    }
    // Tier 1.2: Any N in Preferred
    if (preferredSeats.length >= numToPick)
      return preferredSeats.slice(0, numToPick);

    // Tier 2.1: Serial in All Available
    if (formattedAvailableSeats.length >= numToPick) {
      for (let i = 0; i <= formattedAvailableSeats.length - numToPick; i++) {
        let potentialGroup = formattedAvailableSeats.slice(i, i + numToPick);
        let isSerial = true;
        for (let j = 0; j < potentialGroup.length - 1; j++) {
          if (potentialGroup[j + 1].number !== potentialGroup[j].number + 1) {
            isSerial = false;
            break;
          }
        }
        if (isSerial) return potentialGroup;
      }
    }
    // Tier 2.2: Any N in All Available
    if (formattedAvailableSeats.length >= numToPick)
      return formattedAvailableSeats.slice(0, numToPick);

    // Fallback: Take whatever is available up to numToPick
    if (formattedAvailableSeats.length > 0)
      return formattedAvailableSeats.slice(
        0,
        Math.min(numToPick, formattedAvailableSeats.length)
      );

    return []; // Should not happen if formattedAvailableSeats was not empty initially
  }

  async function selectSeats() {
    if (!extension.enabled) {
      R_LOG("Extension disabled - aborting seat selection");
      return;
    }
    if (extension.seatSelectionInProgress) {
      R_LOG("Seat selection already in progress.");
      return;
    }
    extension.seatSelectionInProgress = true;
    extension.attemptedSeatTitlesInThisRun.clear(); // Clear for this new selection attempt (e.g. new bogie)
    R_LOG(
      `Starting AGGRESSIVE seat selection. Need ${extension.SEATS_TO_SELECT_NUM} seats. System max: ${extension.MAX_SYSTEM_SELECTABLE_SEATS}.`
    );

    let currentSelectedByDOM = document.querySelectorAll(
      ".seat-wrapper button.btn-seat.seat-selected"
    ).length;

    while (currentSelectedByDOM < extension.SEATS_TO_SELECT_NUM) {
      if (currentSelectedByDOM >= extension.MAX_SYSTEM_SELECTABLE_SEATS) {
        R_LOG(
          `System max of ${extension.MAX_SYSTEM_SELECTABLE_SEATS} seats already selected or reached. Stopping.`
        );
        break;
      }

      const seatsStillNeeded =
        extension.SEATS_TO_SELECT_NUM - currentSelectedByDOM;
      const systemCanStillTake =
        extension.MAX_SYSTEM_SELECTABLE_SEATS - currentSelectedByDOM;
      let numToAttemptThisBatch = Math.min(
        seatsStillNeeded,
        systemCanStillTake
      );

      if (numToAttemptThisBatch <= 0) {
        // Should be caught by outer while, but defensive
        R_LOG("No more seats needed or system cannot take more.");
        break;
      }

      // Get available seats, EXCLUDING those already attempted in this entire selectSeats() run
      let freshAvailableSeatElements = getAvailableSeatElements().filter(
        (el) => !extension.attemptedSeatTitlesInThisRun.has(el.title)
      );

      if (freshAvailableSeatElements.length === 0) {
        R_WARN("No more available (and unattempted) seats found to pick from.");
        break;
      }

      let seatsForThisBatch = pickSeatsWithStrategy(
        freshAvailableSeatElements,
        numToAttemptThisBatch
      );

      if (seatsForThisBatch.length === 0) {
        R_WARN(
          `Strategy couldn't find ${numToAttemptThisBatch} seats from ${freshAvailableSeatElements.length} available. May try smaller batch or stop.`
        );
        if (numToAttemptThisBatch > 1) {
          // If we were trying for multiple, try for just 1 as a last resort
          seatsForThisBatch = pickSeatsWithStrategy(
            freshAvailableSeatElements,
            1
          );
          if (seatsForThisBatch.length === 0) {
            R_WARN("Strategy couldn't even find 1 seat. Stopping attempts.");
            break;
          }
          R_LOG("Retrying with a batch of 1 seat.");
        } else {
          R_WARN("Strategy couldn't find even 1 seat. Stopping attempts.");
          break;
        }
      }

      R_LOG(
        `Attempting to click batch of ${
          seatsForThisBatch.length
        } seats: ${seatsForThisBatch.map((s) => s.title).join(", ")}`
      );

      let clickPromises = [];
      for (const seatObj of seatsForThisBatch) {
        extension.attemptedSeatTitlesInThisRun.add(seatObj.title); // Mark as attempted for this entire run
        clickPromises.push(clickSeatAndWait(seatObj.element));
        //  OPTIMIZED: Minimal delay between clicks in batch for DOM stability
        if (seatsForThisBatch.length > 1) {
          await new Promise((r) =>
            setTimeout(r, extension.CLICK_BATCH_DELAY_MS)
          );
        }
      }

      const results = await Promise.allSettled(clickPromises);
      let successfulInBatch = 0;
      results.forEach((result) => {
        if (result.status === "fulfilled" && result.value.success) {
          successfulInBatch++;
        } else if (result.status === "fulfilled") {
          R_WARN(
            `Seat ${result.value.title} failed selection: ${result.value.reason}`
          );
        } else {
          // status === 'rejected'
          R_ERR(`Promise for a seat click rejected: ${result.reason}`);
        }
      });

      // CRITICAL: Re-evaluate selected count directly from DOM after batch processing
      currentSelectedByDOM = document.querySelectorAll(
        ".seat-wrapper button.btn-seat.seat-selected"
      ).length;
      R_LOG(
        `Batch complete. Successful in batch (reported by promises): ${successfulInBatch}. Total selected (from DOM): ${currentSelectedByDOM}. Target: ${extension.SEATS_TO_SELECT_NUM}.`
      );

      if (currentSelectedByDOM >= extension.SEATS_TO_SELECT_NUM) {
        R_LOG("Target seat count met or exceeded!");
        break;
      }

      if (
        seatsForThisBatch.length < numToAttemptThisBatch &&
        currentSelectedByDOM < extension.SEATS_TO_SELECT_NUM
      ) {
        R_LOG(
          "Could not pick a full batch, but still need seats. Will retry if seats are available."
        );
      }

      // If no seats were successfully selected in this batch AND we still need more,
      // and there were no available seats left to try for a full batch, break to avoid infinite loop.
      const remainingAvailableAfterAttempt = getAvailableSeatElements().filter(
        (el) => !extension.attemptedSeatTitlesInThisRun.has(el.title)
      ).length;

      if (
        successfulInBatch === 0 &&
        remainingAvailableAfterAttempt === 0 &&
        currentSelectedByDOM < extension.SEATS_TO_SELECT_NUM
      ) {
        R_WARN(
          "No seats selected in last batch and no more unattempted seats. Stopping."
        );
        break;
      }

      //  OPTIMIZED: Minimal delay between batches for DOM stability
      await new Promise((r) =>
        setTimeout(r, extension.POST_BATCH_RETRY_DELAY_MS)
      );
    }

    if (currentSelectedByDOM >= extension.SEATS_TO_SELECT_NUM) {
      R_LOG(
        `🎉 Successfully selected ${currentSelectedByDOM} (>=${extension.SEATS_TO_SELECT_NUM}) seats!`
      );
    } else {
      R_WARN(
        ` Could only select ${currentSelectedByDOM} out of ${extension.SEATS_TO_SELECT_NUM} desired seats.`
      );
    }
    extension.seatSelectionInProgress = false;
  }

  //  OPTIMIZED: Replace delay with element detection
  async function waitForSeatMapAndSelect() {
    R_LOG("Waiting for seat map to load...");
    if (extension.seatMapObserver) extension.seatMapObserver.disconnect();

    // Check if seat map is already available
    if (getAvailableSeatElements().length > 0) {
      R_LOG("Seat map already available. Proceeding.");
      selectSeats();
      return;
    }

    try {
      // Wait for any seat to appear
      await Promise.race([
        elementReady(".seat-wrapper button.btn-seat"),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Timeout")),
            extension.SEAT_MAP_LOAD_TIMEOUT_MS
          )
        ),
      ]);

      // Once seats are found, proceed
      R_LOG("Seat map detected!");
      selectSeats();
    } catch (err) {
      R_WARN(
        `Timeout: Seat map did not load within ${extension.SEAT_MAP_LOAD_TIMEOUT_MS}ms.`
      );
      extension.seatSelectionInProgress = false;
    }
  }

  //  OPTIMIZED: Replace delay-based retries with element detection
  async function selectBestBogie() {
    if (!extension.enabled) {
      R_LOG("Extension disabled - aborting bogie selection");
      return;
    }
    let attempts = 0;
    const maxAttempts = 5;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        R_LOG(`Attempt ${attempts}/${maxAttempts} to select best bogie`);

        // Wait for dropdown to be available and populated
        const dropdown = await Promise.race([
          new Promise((resolve) => {
            // First check if dropdown already exists
            const existing = document.querySelector("#select-bogie");
            if (
              existing &&
              existing.options.length > 1 &&
              !existing.options[0].textContent.includes("Loading") &&
              !existing.options[0].disabled &&
              existing.options[0].value !== ""
            ) {
              resolve(existing);
              return;
            }

            // Otherwise wait for it
            const observer = new MutationObserver(() => {
              const dropdown = document.querySelector("#select-bogie");
              if (
                dropdown &&
                dropdown.options.length > 1 &&
                !dropdown.options[0].textContent.includes("Loading") &&
                !dropdown.options[0].disabled &&
                dropdown.options[0].value !== ""
              ) {
                observer.disconnect();
                resolve(dropdown);
              }
            });

            observer.observe(document.body, {
              childList: true,
              subtree: true,
            });
          }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("Dropdown not ready")), 5000)
          ),
        ]);

        // Find the best bogie (with most seats)
        let maxSeats = -1,
          bestOption = null;
        for (const option of dropdown.options) {
          if (option.disabled || option.value === "") continue;
          const seats = parseInt(
            option.textContent.match(/(\d+)\s*Seat/)?.[1] || "0",
            10
          );
          if (seats > maxSeats) {
            maxSeats = seats;
            bestOption = option;
          }
        }

        if (bestOption) {
          if (dropdown.value !== bestOption.value) {
            R_LOG(` Selecting best bogie: ${bestOption.textContent}`);
            dropdown.value = bestOption.value;
            dropdown.dispatchEvent(new Event("change", { bubbles: true }));

            // Wait a moment for any popup to appear after bogie selection
            await new Promise((r) => setTimeout(r, 500));

            // Check if service charge popup appeared
            const serviceChargePopupHandled = await handleServiceChargePopup();
            if (serviceChargePopupHandled) {
              R_LOG("Service charge popup handled after bogie selection.");
            }
          } else {
            R_LOG(`Best bogie ${bestOption.textContent} already selected.`);
          }
          extension.seatSelectionInProgress = false;

          //  OPTIMIZED: Directly proceed to wait for seat map
          waitForSeatMapAndSelect();
          return; // Success, exit the function
        } else {
          throw new Error("No valid bogie options with seats found");
        }
      } catch (err) {
        R_ERR(
          `Failed to select bogie (attempt ${attempts}/${maxAttempts}): ${err.message}`
        );

        // Check if early booking popup appeared during bogie selection
        const popupExists = document.querySelector(
          ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
        );

        if (popupExists && extension.currentConfig) {
          R_LOG("Found early booking popup during bogie selection!");
          await handleEarlyBookingPopup(extension.currentConfig);
          // After handling popup, restart bogie selection
          continue;
        }

        // Check if service charge popup appeared during bogie selection
        const serviceChargePopupHandled = await handleServiceChargePopup();
        if (serviceChargePopupHandled) {
          R_LOG("Service charge popup handled. Proceeding to seat selection.");
          waitForSeatMapAndSelect();
          return;
        }

        // Wait a bit before trying again, increasing time with each attempt
        // const retryDelay = 500 * attempts;
        const retryDelay = 0;
        R_LOG(`Waiting ${retryDelay}ms before retry...`);
        await new Promise((resolve) => setTimeout(resolve, retryDelay));

        // Check if we're still on the right page
        if (!document.querySelector("#select-bogie")) {
          R_WARN("Bogie selection dropdown no longer available.");

          // Check if we're back at the train search page
          const bookButtons = document.querySelectorAll(".book-now-btn");
          if (bookButtons.length > 0 && extension.currentConfig) {
            R_LOG("Back at train search page. Trying to find our train again.");
            // Start watching the page again
            startObserving();
            return;
          }
        }
      }
    }

    // If we've exhausted all attempts
    R_WARN(
      `Failed to select bogie after ${maxAttempts} attempts. Resuming observation.`
    );
    extension.seatSelectionInProgress = false;

    // Resume watching for changes
    startObserving();
  }

  function startObserving() {
    if (!extension.enabled) {
      R_LOG("Cannot start observation - extension is disabled");
      return;
    }

    // Stop any existing observation
    if (extension.mainObserver) {
      extension.mainObserver.disconnect();
    }

    // Start heartbeat if not already running
    setupHeartbeat();

    extension.mainObserver = new MutationObserver(async (mutations) => {
      if (!extension.enabled) {
        // Double-check that extension is still enabled
        extension.mainObserver.disconnect();
        return;
      }

      // Check if there are relevant DOM changes for our train configurations
      const trainHeaders = document.querySelectorAll("h2");
      if (trainHeaders.length > 0 && extension.configurations.length > 0) {
        // Check if we have matching trains
        for (const config of extension.configurations) {
          for (const h2 of trainHeaders) {
            if (h2.textContent.includes(config.trainName)) {
              const trainCard = h2.closest(".trip-name")?.parentElement;
              if (trainCard) {
                const seatBlocks = trainCard.querySelectorAll(
                  ".seat-class-and-fare"
                );
                for (const seat of seatBlocks) {
                  if (
                    seat
                      .querySelector(".seat-class-name")
                      ?.textContent.trim() === config.seatClass
                  ) {
                    const bookBtn = seat
                      .closest(".seat-class-and-fare")
                      ?.nextElementSibling?.querySelector(".book-now-btn");
                    if (bookBtn && !bookBtn.disabled) {
                      R_LOG(
                        `MutationObserver: BOOK NOW button found for ${config.trainName} - ${config.seatClass}! Clicking...`
                      );

                      // Set current configuration before clicking
                      extension.currentConfig = config;
                      extension.SEATS_TO_SELECT_NUM = config.seatCount;
                      extension.AVOID_EDGE_SEATS_COUNT =
                        config.avoidEdgeSeats || 8;

                      // Temporarily disconnect observer during booking process
                      extension.mainObserver.disconnect();

                      // Click the button
                      bookBtn.click();

                      // Wait a moment to see if early booking popup appears
                      await new Promise((r) => setTimeout(r, 1000));
                      const popupHandled = await handleEarlyBookingPopup(
                        config
                      );

                      if (!popupHandled) {
                        // No popup appeared, proceed with regular flow
                        selectBestBogie();
                      }
                      return;
                    } else {
                      window.location.reload();
                    }
                  }
                }
              }
            }
          }
        }
      }

      // Check if we're already on the seat selection page and need to continue
      if (document.querySelector("#select-bogie") && extension.currentConfig) {
        R_LOG(
          "MutationObserver: Found we're on seat selection page. Starting bogie selection."
        );
        // Temporarily disconnect observer during booking process
        extension.mainObserver.disconnect();
        selectBestBogie();
      }
    });

    extension.mainObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
    R_LOG("Observer started - Watching for configured trains.");
  }

  // Set up heartbeat for regular checks
  let heartbeatInterval = null;

  function setupHeartbeat() {
    // Clear any existing heartbeat first
    clearHeartbeat();

    // Set up new heartbeat
    heartbeatInterval = setInterval(() => {
      if (!extension.enabled) {
        clearHeartbeat();
        return;
      }

      // Check for any popups that might have been missed
      const popupExists = document.querySelector(
        ".swal2-popup.swal2-modal.swal2-icon-error.swal2-show"
      );
      if (popupExists && extension.currentConfig) {
        R_WARN("Found unhandled popup during heartbeat check!");
        handleEarlyBookingPopup(extension.currentConfig);
      }
    }, 5000); // Check every 5 seconds

    R_LOG("Heartbeat monitoring started");
  }

  function clearHeartbeat() {
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
      R_LOG("Heartbeat monitoring stopped");
    }
  }

  // Enhance stopObserving function to fully clean up all observers and timers
  function stopObserving() {
    if (extension.mainObserver) {
      extension.mainObserver.disconnect();
      extension.mainObserver = null;
      R_LOG("Main observer stopped.");
    }

    if (extension.seatMapObserver) {
      extension.seatMapObserver.disconnect();
      extension.seatMapObserver = null;
      R_LOG("Seat map observer stopped.");
    }

    clearHeartbeat();

    // Reset state variables to prevent ongoing actions
    extension.seatSelectionInProgress = false;
    extension.earlyBookingRetryCount = 0;
    extension.attemptedSeatTitlesInThisRun.clear();
    extension.currentConfig = null;

    R_LOG("Extension fully stopped and reset.");
  }

  // Listen for configuration changes
  chrome.storage.onChanged.addListener(function (changes) {
    if (
      changes.enabled ||
      changes.trainConfigurations ||
      changes.scheduledTime
    ) {
      loadConfigurations();
    }
  });

  // Initialize the extension
  loadConfigurations();
})();
