' Only the one-time display code goes on screen. The polling secret lives
' in this scene until approval, cancellation or expiry.
sub showPairCode(data as object, qr as string)
    m.pairSecret = data.secret
    m.pairClock = createObject("roTimespan")
    m.pairSeconds = data.expiresIn
    rows("Sign in with phone",["Cancel"],"pair")
    m.list.translation = [72,517]
    m.list.numRows = 1
    m.top.findNode("pairPanel").visible = true
    m.top.findNode("pairCode").text = left(data.code,3) + "   " + right(data.code,3)
    m.top.findNode("pairHost").text = m.host
    m.top.findNode("pairQr").uri = qr
    waitForApproval()
end sub

sub waitForApproval()
    seconds = m.pairSeconds - int(m.pairClock.totalMilliseconds()/1000)
    if seconds <= 0
        endPairing("Code expired. Choose Sign in with phone for another code.")
        return
    end if
    m.status.text = "Waiting for approval    ·    " + clockText(seconds) + " remaining"
    m.pairTimer.control = "start"
end sub

sub pollPairing()
    if m.stage = "pair" and m.task = invalid then request("pair/status",{secret:m.pairSecret})
end sub

sub endPairing(message = "" as string)
    m.pairTimer.control = "stop"
    m.pairClock = invalid
    m.top.findNode("pairPanel").visible = false
    m.top.findNode("pairCode").text = ""
    m.top.findNode("pairQr").uri = ""
    home()
    if m.pairSecret <> ""
        task = createObject("roSGNode","Request")
        task.host = m.host
        task.route = "pair/cancel"
        task.body = formatJson({secret:m.pairSecret})
        m.pairSecret = ""
        m.pairCancel = task
        task.control = "RUN"
    end if
    if message <> "" then m.status.text = message
end sub

sub pairingReply(r as object)
    data = r.data
    if r.ok and r.route = "pair/start"
        if type(data) = "roAssociativeArray" and getInterface(data.secret,"ifString") <> invalid and getInterface(data.code,"ifString") <> invalid
            if createObject("roRegex","^[0-9a-f]{32}$","").isMatch(data.secret) and createObject("roRegex","^[0-9]{6}$","").isMatch(data.code)
                if getInterface(data.expiresIn,"ifInt") <> invalid and data.expiresIn > 0 and data.expiresIn <= 120
                    m.pairSecret = data.secret
                    if m.cancelled then endPairing() else showPairCode(data,r.qr)
                    m.cancelled = false
                    return
                end if
            end if
        end if
    else if r.ok and type(data) = "roAssociativeArray"
        if getInterface(data.token,"ifString") <> invalid and data.token <> ""
            m.pairSecret = ""
            endPairing()
            m.token = data.token
            if m.cancelled then request("logout",{}) else request("profiles")
            m.cancelled = false
            return
        end if
        if not m.cancelled and data.pending = true
            waitForApproval()
            return
        end if
    end if
    if m.cancelled
        endPairing()
    else if r.status = 410
        m.pairSecret = ""
        endPairing("Code expired. Choose Sign in with phone for another code.")
    else if r.status = 429
        endPairing("Please wait before requesting another code.")
    else if r.route = "pair/status" and r.status = 0
        waitForApproval()
    else
        endPairing("Phone sign-in is unavailable. Enter your server access code instead.")
    end if
    m.cancelled = false
end sub
