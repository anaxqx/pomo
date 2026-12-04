// Prints "on" or "off" for the main display.
//
// CGDisplayIsAsleep reports main-display sleep on Apple silicon.
import CoreGraphics

print(CGDisplayIsAsleep(CGMainDisplayID()) != 0 ? "off" : "on")
