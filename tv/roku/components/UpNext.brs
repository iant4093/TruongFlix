sub initNext()
    m.prompt = m.top.findNode("prompt")
    m.promptTitle = m.top.findNode("promptTitle")
    m.promptHint = m.top.findNode("promptHint")
    m.streak = 0
    m.sleep = invalid
    m.nextAt = invalid
    m.skipped = {}
    m.noNext = false
    m.following = false
    m.autoplay = true
end sub

sub prepareVideo(target as object)
    if m.active = invalid or m.active.id <> target.id or m.active.type <> target.type
        m.subDelay = 0
        m.markerDraft = invalid
        m.subtitleId = invalid
        m.skipped = {}
        m.noNext = false
        m.nextAt = invalid
        if not m.following then m.streak = 0
        m.following = false
        if m.sleep <> invalid and m.sleep.atEnd then m.sleep = invalid
    end if
    m.prompt.visible = false
    m.promptKey = ""
end sub

function askAgain() as boolean
    n = m.stream.askAfter
    return n <> invalid and n > 0 and m.streak + 1 >= n
end function

function canAdvance() as boolean
    if m.roomGuest or m.stream.next = invalid or m.noNext or not m.autoplay then return false
    if m.sleep <> invalid and m.sleep.atEnd then return false
    return not askAgain()
end function

sub promptFor(command as string, title as string, help as string)
    m.promptTitle.text = title
    m.promptHint.text = help
    m.promptKey = command
    m.prompt.visible = true
end sub

' Use media time for autoplay so pausing, buffering or seeking back does not
' start the next title in the background. Only the sleep timer uses wall time.
sub promptAt(position as float, duration as float)
    if m.settings.visible or m.closing <> "" then return
    if m.sleep <> invalid and not m.sleep.atEnd
        if m.sleep.started.totalMilliseconds() >= m.sleep.minutes * 60000
            m.sleep = invalid
            m.noNext = true
            leaveRoom()
            m.player.control = "pause"
            promptFor("resume","Sleep timer ended","OK to continue    ·    Back to close")
            return
        end if
    end if
    if m.player.state <> "playing" or duration <= 0 or m.resumeAt > 0 then return
    prepareNextEpisode(position,duration)
    credits = duration * 0.9
    if credits < duration - 30 then credits = duration - 30
    hasCredits = false
    for each segment in m.stream.segments
        if segment.kind = "credits"
            credits = segment.start
            hasCredits = true
        else if position >= segment.start and position < segment.end-1
            id = segment.kind + segment.start.toStr()
            if not m.skipped.doesExist(id)
                m.skip = {id:id, seconds:segment.end}
                if segment.kind = "intro" and m.stream.skipIntro = true and not m.roomGuest
                    m.skipped[id] = true
                    seekTo(segment.end)
                else
                    if segment.kind = "intro" then label = "Skip intro" else label = "Skip recap"
                    promptFor("skip",label,"OK to skip    ·    Back to dismiss")
                end if
                return
            end if
        end if
    end for
    if position < credits then m.nextAt = invalid
    if not m.roomGuest and m.stream.next <> invalid and position >= credits and not m.noNext and m.autoplay and (m.sleep = invalid or not m.sleep.atEnd)
        if askAgain()
            promptFor("next","Are you still watching?","OK to play next    ·    Back to dismiss")
        else
            if m.nextAt = invalid
                m.nextAt = duration
                if hasCredits and position + 10 < duration then m.nextAt = position + 10
            end if
            leftSec = int(m.nextAt - position + 0.99)
            if leftSec <= 0
                finishVideo("auto")
            else
                promptFor("next",m.stream.next.label,"Next in " + leftSec.toStr() + "s    ·    OK now    ·    Back to dismiss")
            end if
        end if
        return
    end if
    m.prompt.visible = false
end sub

function promptAction(key as string) as boolean
    if not m.prompt.visible or (key <> "back" and key <> "OK") then return false
    m.prompt.visible = false
    if m.promptKey = "skip"
        m.skipped[m.skip.id] = true
        if key = "OK" then seekTo(m.skip.seconds)
    else if m.promptKey = "next"
        if key = "OK" then finishVideo("next") else m.noNext = true
    else if m.promptKey = "resume"
        if key = "OK" then m.player.control = "resume" else finishVideo("return")
    end if
    return true
end function

sub sleepOptions()
    beginPlaybackMenu("Sleep timer", "settings")
    cursor = 1
    addOption("Off", {kind:"sleep",minutes:0}, m.sleep = invalid)
    for each mins in [15,30,45,60,90]
        if m.sleep <> invalid and m.sleep.minutes = mins then cursor = m.actions.count()
        addOption(mins.toStr()+" min", {kind:"sleep",minutes:mins}, m.sleep <> invalid and m.sleep.minutes = mins)
    end for
    if m.sleep <> invalid and m.sleep.atEnd then cursor = m.actions.count()
    addOption("End of this title", {kind:"sleep",minutes:-1}, m.sleep <> invalid and m.sleep.atEnd)
    showPlaybackMenu(cursor)
end sub

' Resolve an adjacent episode on the host while there is still time to
' prepare it. This must not block pause, seeking or a progress heartbeat.
sub prepareNextEpisode(position as float, duration as float)
    if m.queued or m.roomGuest or m.noNext or not m.autoplay or m.stream.next <> invalid or m.nextChecked then return
    if m.library.menus <> true or m.active.type <> "episode" or m.active.alternate <> invalid or m.profile.maturity <> "all" then return
    if m.sleep <> invalid and m.sleep.atEnd then return
    threshold = duration * 0.7
    if threshold > duration - 300 then threshold = duration - 300
    if threshold < duration * 0.5 then threshold = duration * 0.5
    if position < threshold then return
    m.nextChecked = true
    m.nextTask = playbackRequest("play/next", {quality:m.active.sourceQuality})
    m.nextTask.observeField("reply","nextEpisodeReady")
    m.nextTask.control = "RUN"
end sub

sub nextEpisodeReady(event as object)
    if m.nextTask = invalid or not m.player.visible then return
    if not event.getRoSGNode().isSameNode(m.nextTask) then return
    m.nextTask = invalid
    reply = event.getData()
    if not reply.ok or m.queued or m.roomGuest or m.stream.next <> invalid then return
    ready = reply.data.ready
    if ready = invalid then return
    m.stream.next = {type:"episode",id:ready.id,label:ready.label,resume:-1,sourceQuality:m.active.sourceQuality}
end sub
