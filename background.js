const ALARM_NAME = "railwayBookingAlarm";

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "scheduleBooking") {
    // Clear any existing alarm first
    chrome.alarms.clear(ALARM_NAME, (wasCleared) => {
      console.log("Previous alarm cleared:", wasCleared);
      chrome.alarms.create(ALARM_NAME, {
        when: request.scheduleTime,
      });
      console.log(
        `Alarm set for ${new Date(request.scheduleTime).toLocaleString()}`
      );
      // Store the URL along with the alarm, or retrieve from storage when alarm fires
      chrome.storage.local.set(
        { bookingUrlForAlarm: request.bookingUrl },
        () => {
          sendResponse({ success: true });
        }
      );
    });
    return true; // Indicates that the response will be sent asynchronously
  } else if (request.action === "clearSchedule") {
    chrome.alarms.clear(ALARM_NAME, (wasCleared) => {
      if (wasCleared) {
        chrome.storage.local.remove(
          ["bookingUrlForAlarm", "scheduledAlarm"],
          () => {
            console.log("Alarm and stored URL cleared.");
            sendResponse({ success: true });
          }
        );
      } else {
        sendResponse({ success: false, error: "No alarm to clear or error." });
      }
    });
    return true; // Indicates that the response will be sent asynchronously
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    console.log("Alarm triggered!", new Date().toLocaleString());
    chrome.storage.local.get(
      ["bookingUrlForAlarm", "bookingSettings"],
      (result) => {
        if (result.bookingUrlForAlarm) {
          chrome.tabs.create({ url: result.bookingUrlForAlarm }, (tab) => {
            console.log(
              "Tab opened:",
              tab.id,
              "to URL:",
              result.bookingUrlForAlarm
            );
            // Optional: Inject content script programmatically if needed,
            // but manifest should handle it for matching URLs.

            // Clear the alarm info from storage after it has fired and tab is opened
            chrome.storage.local.remove(
              ["bookingUrlForAlarm", "scheduledAlarm"],
              () => {
                console.log("Fired alarm info cleared from storage.");
              }
            );
          });
        } else {
          console.error("Booking URL not found in storage when alarm fired.");
        }
      }
    );
  }
});

// Optional: Keep service worker alive for alarms if needed, though `when` should suffice.
// chrome.runtime.onStartup.addListener(() => {
//   console.log('Extension started up');
// });
// chrome.runtime.onInstalled.addListener(() => {
//   console.log('Extension installed');
// });

console.log("Background script loaded and listening for alarms/messages.");
