sub playItem(target as object, startAt = invalid as dynamic, convert = false as boolean, choice = invalid as dynamic, paused = false as boolean)
    prepareVideo(target)
    m.active = target
    m.startPaused = paused
    m.holdPause = paused
    rate = "profile"
    if m.room <> invalid then rate = m.room.rate
    body = {
        serverSpeed: rate
        profile: m.profile.id
        key: m.key
        type: target.type
        id: target.id
        formats: nativeFormats()
        subtitleId: m.subtitleId
        alternate: target.alternate
        ' Start converted video on the requested frame even when PlayStart rounds to seconds.
        startAtFrame: true
        forceConversion: convert
    }
    if m.deviceQuality <> invalid then body.quality = m.deviceQuality
    if m.audioDelay <> 0 then body["audioDelay"] = m.audioDelay
    if m.subDelay <> 0 then body["subDelay"] = m.subDelay
    if choice <> invalid then body.append(choice)
    if startAt <> invalid and startAt >= 0 then body.start = startAt
    m.forcedConversion = body.forceConversion = true
    request("play", body)
end sub

function canRetryVideo() as boolean
    if m.forcedConversion then return false
    return m.stream.mode = "direct" or m.stream.remux = "copy" or m.stream.remux = "audio"
end function

sub beginVideo(data as object)
    m.stream = data
    initVideoQueue()
    m.nextChecked = false
    m.closing = ""
    m.pending = invalid
    m.mediaRate = 1.0
    if data.renderedSpeed <> invalid and data.renderedSpeed > 0 then m.mediaRate = data.renderedSpeed
    m.resumeAt = (data.start - data.offset) / m.mediaRate
    m.seekSent = false
    m.pauseAt = invalid
    if m.startPaused then m.pauseAt = m.resumeAt
    m.player.autoPlayAfterSeek = true
    m.played = 0
    m.clock = invalid
    m.last = data.start
    content = createObject("roSGNode", "ContentNode")
    content.title = data.title
    content.url = m.host + data.url
    content.streamFormat = "mp4"
    if data.container = "mkv" then content.streamFormat = "mkv"
    if data.mode = "hls" then content.streamFormat = "hls"
    content.playStart = int(m.resumeAt)
    m.player.content = content
    m.player.visible = true
    m.top.setFocus(true)
    m.player.control = "play"
    title = data.title
    if data.subtitle <> invalid and data.subtitle <> ""
        ' Standalone labels already include the show. Desktop sends the episode line.
        if left(data.subtitle,len(title)+3) = title + " · " then title = data.subtitle else title += " · " + data.subtitle
    end if
    m.top.findNode("playing").text = title
    m.options.focusBitmapUri = "pkg:/images/row-focus.9.png"
    showControls()
    m.timer.control = "start"
    checkQueue(true)
end sub

' Measure time actually playing. A seek, a pause or the wait for a
' connection does not count towards a profile's viewing limit.
sub sampleTime()
    if m.clock <> invalid
        m.played += m.clock.totalMilliseconds() / 1000.0
        m.clock = invalid
    end if
    if m.player.state = "playing" then m.clock = createObject("roTimespan")
end sub

' Some players accept PlayStart but start at zero. Correct it only
' once, and never save preroll over the requested resume position.
sub checkResume()
    if not m.player.visible then return
    ' A growing HLS stream can start near its live edge even with PlayStart = 0.
    if m.stream.mode = "hls" and m.stream.growing = true and m.player.state = "playing" and not m.seekSent
        m.seekSent = true
        if abs(m.player.position - m.resumeAt) >= 1 then m.player.seek = m.resumeAt
    end if
    if m.resumeAt <= 0 then return
    if m.player.position + 1 >= m.resumeAt
        m.resumeAt = 0
    else if m.player.state = "playing" and not m.seekSent
        m.seekSent = true
        m.player.seek = m.resumeAt
    end if
end sub

function snapshot() as object
    duration = m.stream.duration
    if duration <= 0 then duration = m.player.duration * m.mediaRate + m.stream.offset
    position = m.player.position * m.mediaRate + m.stream.offset
    if m.player.state = "finished" and duration > 0
        m.last = duration
    else if m.player.state <> "error" and m.player.state <> "stopped"
        if m.resumeAt <= 0 then m.last = position
    end if
    return {
        profile: m.profile.id
        key: m.key
        type: m.active.type
        id: m.active.id
        token: m.stream.token
        time: m.last
        duration: duration
        totalWatched: m.played
    }
end function

sub heartbeat()
    if not m.player.visible then return
    sampleTime()
    checkQueue()
    if m.task = invalid and m.played > 0 then request("progress", snapshot())
end sub

sub playerState()
    if not m.player.visible then return
    if m.trailer
        if m.player.state = "error" or m.player.state = "finished" then stopTrailer()
        return
    end if
    sampleTime()
    checkResume()
    state = m.player.state
    ' The decoder can briefly show a paused preroll before its first playing event.
    if state = "playing" and (m.holdPause or (m.settings.visible and m.room = invalid)) and m.resumeAt <= 0 then m.player.control = "pause"
    showControls()
    if state = "error"
        if canRetryVideo() then finishVideo("retry") else finishVideo("error")
    else if state = "finished"
        if m.roomGuest
            m.waitingNext = createObject("roTimespan")
            roomNotice("Waiting for the next title    ·    Back to leave")
        else if canAdvance()
            finishVideo("auto")
        else if m.stream.next <> invalid and askAgain() and not m.noNext and m.autoplay and m.sleep = invalid
            finishVideo("ask")
        else
            finishVideo("return")
        end if
    else if state = "stopped"
        finishVideo("return")
    else if state = "paused"
        heartbeat()
    end if
end sub

sub finishVideo(action as string)
    if not m.player.visible then return
    if (action = "next" or action = "auto" or action = "ask") and m.stream.next = invalid
        if action = "next" then return
        action = "return"
    end if
    clearRemotes()
    if m.incoming <> invalid and m.incoming.action <> "stop" and action <> "retry" and action <> "restart" and action <> "handoff" then finishCommand(false)
    if action = "return" or action = "blocked" or action = "error" or action = "ask" then leaveRoom()
    closeQueue()
    if m.nextTask <> invalid
        m.nextTask.unobserveField("reply")
        m.nextTask.control = "STOP"
        m.nextTask = invalid
    end if
    clearPreview()
    cancelSubtitleRequest()
    m.timer.control = "stop"
    m.hide.control = "stop"
    m.settings.visible = false
    m.options.focusBitmapUri = m.optionsDefaultFocus
    m.top.findNode("syncHint").visible = false
    m.playbar.visible = false
    sampleTime()
    m.closing = action
    m.pending = snapshot()
    m.prompt.visible = false
    if action = "auto" then m.pending.time = m.pending.duration
    m.player.visible = false
    m.player.control = "stop"
    m.top.setFocus(true)
    m.status.text = "Closing playback…"
    ' A pending heartbeat must finish before we enqueue the final position.
    if m.task = invalid then flushFinal()
end sub

sub flushFinal()
    ' A paused seek may complete without accumulating another millisecond of watch time.
    if m.pending <> invalid and (m.played > 0 or m.startPaused) and m.pending.duration > 0 and m.closing <> "blocked"
        body = m.pending
        m.pending = invalid
        request("progress", body)
    else
        request("stop", {token: m.stream.token})
    end if
end sub

sub playerReply(r as object)
    if r.route = "progress"
        if not r.ok or r.data.blocked <> invalid
            if m.player.visible
                finishVideo("blocked")
                return
            end if
            m.closing = "blocked"
        end if
        if m.closing <> "" then flushFinal()
        return
    end if
    action = m.closing
    m.closing = ""
    stream = m.stream
    m.stream = invalid
    m.player.content = invalid
    if action = "" then return
    if action = "queued"
        playItem(m.chosenNext,queuedResume(m.chosenNext))
    else if action = "handoff"
        playReceivedTitle()
    else if action = "room"
        playRoomTitle()
    else if action = "blocked"
        viewers()
        m.status.text = "Playback ended. Check the server and profile limits."
    else if action = "retry"
        playItem(m.active, m.last, true, {aid: stream.aid, sid: stream.sid}, m.holdPause)
    else if action = "restart"
        playItem(m.active, m.destination, false, m.choice, m.restartPaused)
    else if action = "auto" or action = "next"
        if action = "auto" then m.streak += 1 else m.streak = 0
        m.following = true
        reportRoom({action:"title",type:stream.next.type,id:stream.next.id,position:stream.next.resume})
        playItem(stream.next, queuedResume(stream.next))
    else if action = "ask"
        m.afterTitle = stream.next
        rows("Are you still watching?", ["Play    " + stream.next.label, "Return to library"], "continue")
        m.status.text = ""
    else if action = "error"
        returnToLibrary(false)
        m.status.text = "Playback failed. Check the server or try another title."
    else
        returnToLibrary()
    end if
end sub

sub returnToLibrary(refresh = true as boolean)
    m.sleep = invalid
    m.streak = 0
    fromEpisodeMenu = m.active <> invalid and m.active.fromEpisodeMenu = true
    m.active = invalid
    if fromEpisodeMenu and m.panels.count() > 1
        ' Drop the quality choices and restore the selected episode without
        ' replaying the request. Refresh watch progress on leaving Discover.
        m.menuDirty = true
        menuBack()
        return
    end if
    clearMenus()
    showLibrary()
    if refresh then loadLibrary()
end sub
