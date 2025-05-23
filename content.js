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
    CLICK_BATCH_DELAY_MS: 10, // ⚡ REDUCED from 50ms - Tiny delay between initiating clicks in a batch
    POST_BATCH_RETRY_DELAY_MS: 50, // ⚡ REDUCED from 200ms - Minimum delay for DOM updates
    SEAT_CONFIRMATION_TIMEOUT_MS: 2000, // ⚡ REDUCED from 3500ms - Maximum time to wait for seat confirmation
    SEAT_MAP_LOAD_TIMEOUT_MS: 5000, // ⚡ REDUCED from 10000ms - Maximum wait for seat map to load

    // State
    mainObserver: null,
    seatSelectionInProgress: false,
    seatMapObserver: null,
    attemptedSeatTitlesInThisRun: new Set(), // Tracks seats clicked in the current selectSeats() invocation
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
          stopObserving();
          clearScheduledBooking();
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
      R_LOG("⏰ Scheduled time reached! Starting observations.");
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
  function immediatelyCheckForTrains() {
    if (!extension.enabled) return;

    R_LOG("Immediately checking for matching trains...");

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
                    `🚀 BOOK NOW button found for ${config.trainName} - ${config.seatClass}! Clicking...`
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

                  // ⚡ OPTIMIZED: Directly proceed to bogie selection without delay
                  selectBestBogie();
                  return;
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
              R_LOG(`✅ Seat ${targetNode.title} successfully selected!`);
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
        // ⚡ OPTIMIZED: Minimal delay between clicks in batch for DOM stability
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

      // ⚡ OPTIMIZED: Minimal delay between batches for DOM stability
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
        `⚠️ Could only select ${currentSelectedByDOM} out of ${extension.SEATS_TO_SELECT_NUM} desired seats.`
      );
    }
    extension.seatSelectionInProgress = false;
  }

  // ⚡ OPTIMIZED: Replace delay with element detection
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

  // ⚡ OPTIMIZED: Replace delay-based retries with element detection
  async function selectBestBogie() {
    try {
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
          R_LOG(`✅ Selecting best bogie: ${bestOption.textContent}`);
          dropdown.value = bestOption.value;
          dropdown.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          R_LOG(`Best bogie ${bestOption.textContent} already selected.`);
        }
        extension.seatSelectionInProgress = false;

        // ⚡ OPTIMIZED: Directly proceed to wait for seat map
        waitForSeatMapAndSelect();
      } else {
        R_WARN("No valid bogie options with seats found.");
      }
    } catch (err) {
      R_ERR(`Failed to select bogie: ${err.message}`);
    }
  }

  function startObserving() {
    if (extension.mainObserver) {
      extension.mainObserver.disconnect();
    }

    extension.mainObserver = new MutationObserver(() => {
      if (!extension.enabled) return;

      // Look for BOOK NOW buttons
      const trainHeaders = document.querySelectorAll("h2");

      // Check each configuration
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
                      `🚀 BOOK NOW button found for ${config.trainName} - ${config.seatClass}! Clicking...`
                    );

                    // Set current configuration
                    extension.currentConfig = config;
                    extension.SEATS_TO_SELECT_NUM = config.seatCount;
                    extension.AVOID_EDGE_SEATS_COUNT =
                      config.avoidEdgeSeats || 8;

                    // Click the BOOK NOW button
                    bookBtn.click();

                    // Disconnect observer during selection process
                    extension.mainObserver.disconnect();

                    // ⚡ OPTIMIZED: Directly proceed to bogie selection without delay
                    selectBestBogie();
                    return;
                  }
                }
              }
            }
          }
        }
      }

      // Check if we're on seat selection page after BOOK NOW was clicked
      if (
        document.querySelector("#select-bogie") &&
        !extension.seatSelectionInProgress &&
        !extension.seatMapObserver &&
        extension.currentConfig
      ) {
        R_LOG(
          "Bogie dropdown found, BOOK NOW likely processed. Attempting bogie/seat selection."
        );
        if (extension.mainObserver) extension.mainObserver.disconnect();
        selectBestBogie();
      }
    });

    extension.mainObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
    R_LOG("Observer started - Watching for configured trains.");
  }

  function stopObserving() {
    if (extension.mainObserver) {
      extension.mainObserver.disconnect();
      extension.mainObserver = null;
      R_LOG("Observer stopped.");
    }
    if (extension.seatMapObserver) {
      extension.seatMapObserver.disconnect();
      extension.seatMapObserver = null;
    }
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
